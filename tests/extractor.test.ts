import { test, afterEach } from 'node:test';
import assert from 'node:assert';
import { extractWithRegex, extractWithGemini, extractShipment } from '../src/extractor.ts';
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
  assert.strictEqual(extracted.status, 'delivered');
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
  assert.strictEqual(extracted.status, 'out_for_delivery');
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
