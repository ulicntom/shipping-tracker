import { test, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  extractWithRegex,
  extractShipmentsWithRegex,
  extractShipments,
  extractWithGemini,
  extractShipment,
  extractBatchWithGemini,
  getCarrierTrackingUrl,
} from '../src/extractor.ts';
import type { ParsedEmail } from '../src/types.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.GEMINI_API_KEY;
});

test('extractWithRegex identifies UPS tracking number and Amazon merchant', () => {
  const email: ParsedEmail = {
    gmailMessageId: 'msg-ups',
    threadId: 'th-ups',
    subject: 'Your Amazon.com order of "Ergonomic Office Chair" has shipped!',
    sender: 'auto-confirm@amazon.com',
    receivedAtIso: '2026-11-01T12:00:00.000Z',
    cleanBody: 'Track your package with UPS: 1Z9999999999999999. Estimated delivery by Friday.',
  };

  const extracted = extractWithRegex(email);
  assert.strictEqual(extracted.isShipping, true);
  assert.strictEqual(extracted.trackingNumber, '1Z9999999999999999');
  assert.strictEqual(extracted.carrier, 'UPS');
  assert.strictEqual(extracted.merchant, 'Amazon');
  assert.strictEqual(extracted.status, 'shipped');
  assert.ok(extracted.itemSummary?.includes('Ergonomic Office Chair'));
});

test('extractWithRegex identifies USPS tracking number and delivery status', () => {
  const email: ParsedEmail = {
    gmailMessageId: 'msg-usps',
    threadId: 'th-usps',
    subject: 'Your Best Buy order has been delivered!',
    sender: 'shipping@bestbuy.com',
    receivedAtIso: '2026-11-02T15:00:00.000Z',
    cleanBody: 'Your package was delivered to the front porch. USPS Tracking: 9400111899562549887712.',
  };

  const extracted = extractWithRegex(email);
  assert.strictEqual(extracted.isShipping, true);
  assert.strictEqual(extracted.trackingNumber, '9400111899562549887712');
  assert.strictEqual(extracted.carrier, 'USPS');
  assert.strictEqual(extracted.merchant, 'Best Buy');
  assert.strictEqual(extracted.status, 'shipped', 'Status is shipped; 17TRACK is the source of live delivery status');
  assert.strictEqual(extracted.lastEventText, 'Oznámení: doručeno');
});

test('extractWithRegex extracts Amazon Order ID and TBA tracking', () => {
  const email: ParsedEmail = {
    gmailMessageId: 'msg-tba',
    threadId: 'th-tba',
    subject: 'Out for delivery: Logitech MX Master 3S',
    sender: 'ship-confirm@amazon.com',
    receivedAtIso: '2026-11-02T09:00:00.000Z',
    cleanBody: 'Order #114-1234567-7654321 is on its way to your door with tracking TBA123456789012.',
  };

  const extracted = extractWithRegex(email);
  assert.strictEqual(extracted.trackingNumber, 'TBA123456789012');
  assert.strictEqual(extracted.carrier, 'Amazon Logistics');
  assert.strictEqual(extracted.orderId, '114-1234567-7654321');
  assert.strictEqual(extracted.status, 'shipped');
  assert.strictEqual(extracted.lastEventText, 'Doručuje se');
});

test('extractWithGemini calls API with structured schema and parses response', async () => {
  let capturedUrl = '';
  let capturedBody = '';

  globalThis.fetch = async (url, options) => {
    capturedUrl = String(url);
    capturedBody = String(options?.body);

    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    isShipping: true,
                    orderId: 'APPLE-9988',
                    trackingNumber: '1Z8888888888888888',
                    carrier: 'UPS',
                    merchant: 'Apple',
                    itemSummary: 'iPhone 16 Pro Max 256GB Desert Titanium',
                    status: 'shipped',
                    latestLocation: 'Louisville, KY',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const email: ParsedEmail = {
    gmailMessageId: 'msg-gemini',
    threadId: 'th-gemini',
    subject: 'We have shipped your order!',
    sender: 'order-update@apple.com',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    cleanBody: 'Your iPhone has left our facility via UPS.',
  };

  const result = await extractWithGemini(email, 'test-gemini-key');

  assert.ok(capturedUrl.includes('key=test-gemini-key'));
  assert.ok(capturedBody.includes('responseSchema'));
  assert.strictEqual(result.trackingNumber, '1Z8888888888888888');
  assert.strictEqual(result.carrier, 'UPS');
  assert.strictEqual(result.merchant, 'Apple');
  assert.strictEqual(result.itemSummary, 'iPhone 16 Pro Max 256GB Desert Titanium');
  assert.strictEqual(result.latestLocation, 'Louisville, KY');
});

test('extractShipment falls back to regex when GEMINI_API_KEY is not set', async () => {
  delete process.env.GEMINI_API_KEY;

  const email: ParsedEmail = {
    gmailMessageId: 'msg-fallback',
    threadId: 'th-fallback',
    subject: 'Order Dispatched: 1Z12345E0205271688',
    sender: 'support@ebay.com',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    cleanBody: 'Shipped with UPS tracking 1Z12345E0205271688',
  };

  const result = await extractShipment(email);
  assert.strictEqual(result.trackingNumber, '1Z12345E0205271688');
  assert.strictEqual(result.carrier, 'UPS');
});

test('extractWithRegex identifies European and Czech carriers', () => {
  // Packeta / Zasilkovna
  const packetaEmail: ParsedEmail = {
    gmailMessageId: 'msg-packeta',
    threadId: 'th-packeta',
    subject: 'Zásilkovna: Vaše zásilka Z1234567890 je na cestě k vám',
    sender: 'info@zasilkovna.cz',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    cleanBody: 'Vaše zásilka s číslem Z1234567890 byla odeslána obchodem Alza.',
  };
  const packetaRes = extractWithRegex(packetaEmail);
  assert.strictEqual(packetaRes.isShipping, true);
  assert.strictEqual(packetaRes.trackingNumber, 'Z1234567890');
  assert.strictEqual(packetaRes.carrier, 'Packeta');
  assert.strictEqual(packetaRes.merchant, 'Alza');
  assert.strictEqual(packetaRes.status, 'shipped');
  assert.strictEqual(packetaRes.lastEventText, 'Doručuje se');

  // PPL
  const pplEmail: ParsedEmail = {
    gmailMessageId: 'msg-ppl',
    threadId: 'th-ppl',
    subject: 'PPL: Informace o doručení zásilky 41234567890',
    sender: 'info@ppl.cz',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    cleanBody: 'Zásilka 41234567890 byla úspěšně doručena.',
  };
  const pplRes = extractWithRegex(pplEmail);
  assert.strictEqual(pplRes.trackingNumber, '41234567890');
  assert.strictEqual(pplRes.carrier, 'PPL');
  assert.strictEqual(pplRes.status, 'shipped');
  assert.strictEqual(pplRes.lastEventText, 'Oznámení: doručeno');

  // Ceska Posta / Balikovna
  const cpEmail: ParsedEmail = {
    gmailMessageId: 'msg-cp',
    threadId: 'th-cp',
    subject: 'Balíkovna: Balík DR1234567890C byl připraven k vyzvednutí',
    sender: 'balikovna@cpost.cz',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    cleanBody: 'Číslo balíku: DR1234567890C. Připraveno k vyzvednutí v AlzaBoxu.',
  };
  const cpRes = extractWithRegex(cpEmail);
  assert.strictEqual(cpRes.trackingNumber, 'DR1234567890C');
  assert.strictEqual(cpRes.carrier, 'Balíkovna');
  assert.strictEqual(cpRes.status, 'shipped');
  assert.strictEqual(cpRes.lastEventText, 'Připraveno k vyzvednutí v AlzaBoxu');
});

test('getCarrierTrackingUrl routes all tracking numbers to 17TRACK and returns null for empty', () => {
  assert.strictEqual(
    getCarrierTrackingUrl('Packeta', 'Z1234567890'),
    'https://t.17track.net/en#nums=Z1234567890'
  );
  assert.strictEqual(
    getCarrierTrackingUrl('PPL', '41234567890'),
    'https://t.17track.net/en#nums=41234567890'
  );
  assert.strictEqual(
    getCarrierTrackingUrl('DPD', '01234567890123'),
    'https://t.17track.net/en#nums=01234567890123'
  );
  assert.strictEqual(
    getCarrierTrackingUrl('GLS', '12345678901'),
    'https://t.17track.net/en#nums=12345678901'
  );
  assert.strictEqual(
    getCarrierTrackingUrl('Česká pošta', 'DR1234567890C'),
    'https://t.17track.net/en#nums=DR1234567890C'
  );
  assert.strictEqual(
    getCarrierTrackingUrl('YunExpress', 'YT2630200704530542'),
    'https://t.17track.net/en#nums=YT2630200704530542'
  );
  assert.strictEqual(
    getCarrierTrackingUrl('Unknown Courier', 'XYZ987654321'),
    'https://t.17track.net/en#nums=XYZ987654321'
  );
  assert.strictEqual(getCarrierTrackingUrl('Amazon', '', '112-9988776-5544332'), null);
  assert.strictEqual(getCarrierTrackingUrl(null, '   '), null);
  assert.strictEqual(getCarrierTrackingUrl(null, null), null);
});

test('extractBatchWithGemini chunks emails, handles retry on 429, and returns map', async () => {
  let callCount = 0;
  let receivedBodies: string[] = [];

  globalThis.fetch = async (_url, options) => {
    callCount++;
    receivedBodies.push(String(options?.body));

    if (callCount === 1) {
      // Simulate rate limit 429 with retry-after: 0
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'retry-after': '0' },
      });
    }

    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify([
                    {
                      gmailMessageId: 'msg-batch-1',
                      isShipping: true,
                      shipments: [
                        {
                          orderId: 'ORDER-1',
                          trackingNumber: '1Z1111111111111111',
                          carrier: 'UPS',
                          merchant: 'Nike',
                          itemSummary: 'Air Max 90',
                          status: 'shipped',
                        },
                      ],
                    },
                    {
                      gmailMessageId: 'msg-batch-2',
                      isShipping: false,
                      shipments: [],
                    },
                  ]),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const emails: ParsedEmail[] = [
    {
      gmailMessageId: 'msg-batch-1',
      threadId: 'th-1',
      subject: 'Nike Order Dispatched',
      sender: 'orders@nike.com',
      receivedAtIso: '2026-11-02T10:00:00.000Z',
      cleanBody: 'Your shoes have shipped with UPS tracking 1Z1111111111111111',
    },
    {
      gmailMessageId: 'msg-batch-2',
      threadId: 'th-2',
      subject: 'Your Uber Eats Receipt',
      sender: 'receipts@uber.com',
      receivedAtIso: '2026-11-02T11:00:00.000Z',
      cleanBody: 'Thank you for your burger order from Uber Eats.',
    },
  ];

  const resultMap = await extractBatchWithGemini(emails, 'dummy-key');
  assert.strictEqual(callCount, 2); // 1 retry + 1 success
  assert.strictEqual(resultMap.size, 2);

  const res1 = resultMap.get('msg-batch-1');
  assert.ok(res1);
  assert.strictEqual(res1.isShipping, true);
  assert.strictEqual(res1.shipments.length, 1);
  assert.strictEqual(res1.shipments[0].trackingNumber, '1Z1111111111111111');
  assert.strictEqual(res1.shipments[0].carrier, 'UPS');
  assert.strictEqual(res1.shipments[0].merchant, 'Nike');

  const res2 = resultMap.get('msg-batch-2');
  assert.ok(res2);
  assert.strictEqual(res2.isShipping, false);
  assert.strictEqual(res2.shipments.length, 0);
});

test('extractShipmentsWithRegex splits multi-package digest email into separate shipments', () => {
  const digestEmail: ParsedEmail = {
    gmailMessageId: '1a162a48efa2ab06',
    threadId: 'th-ali-digest',
    subject: 'Your 2 packages have delivery updates',
    sender: 'transaction@notice.aliexpress.com',
    receivedAtIso: '2026-10-22T08:05:13.000Z',
    cleanBody: `
Hi Tomas,
You have 2 packages on their way to you. Click below to stay updated on the delivery progress.
Track packages
.
Package details
At delivery center
Diamond Stone No Base Bar...
400 1500, Diamond
In global transit
【Mini Charger】Baseus 100W...
EU Black 2m Cable, China Mainland
Prices, deals and availability shown in this email reflect offers at send time.
[Extracted Link Data]
[Package #1] Order ID: 3076342289097671 Tracking: AP00841861653304
[Package #2] Order ID: 3077416781427671 Tracking: LR296447985NL
    `.trim(),
  };

  const shipments = extractShipmentsWithRegex(digestEmail);
  assert.strictEqual(shipments.length, 2);

  // Package 1
  assert.strictEqual(shipments[0].orderId, '3076342289097671');
  assert.strictEqual(shipments[0].trackingNumber, 'AP00841861653304');
  assert.strictEqual(shipments[0].carrier, 'Cainiao');
  assert.strictEqual(shipments[0].merchant, 'AliExpress');
  assert.strictEqual(shipments[0].itemSummary, 'Diamond Stone No Base Bar');

  // Package 2
  assert.strictEqual(shipments[1].orderId, '3077416781427671');
  assert.strictEqual(shipments[1].trackingNumber, 'LR296447985NL');
  assert.strictEqual(shipments[1].carrier, 'PostNL');
  assert.strictEqual(shipments[1].merchant, 'AliExpress');
  assert.ok(shipments[1].itemSummary?.includes('Baseus 100W'));
});
