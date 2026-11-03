import { test, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  extractBatchWithGemini,
} from '../src/extractor.ts';
import type { ParsedEmail } from '../src/types.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.GEMINI_API_KEY;
});

test('extractBatchWithGemini sends structured schema and normalizes the parsed response', async () => {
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
                  text: JSON.stringify([
                    {
                      gmailMessageId: 'msg-gemini',
                      isShipping: true,
                      shipments: [
                        {
                          orderId: 'APPLE-9988',
                          trackingNumber: ' 1Z8888888888888888 ',
                          carrier: 'UPS',
                          merchant: 'Apple',
                          itemSummary: 'iPhone 16 Pro Max 256GB Desert Titanium',
                          status: 'delivered',
                          latestLocation: 'Louisville, KY',
                        },
                      ],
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

  const email: ParsedEmail = {
    gmailMessageId: 'msg-gemini',
    threadId: 'th-gemini',
    subject: 'We have shipped your order!',
    sender: 'order-update@apple.com',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    cleanBody: 'Your iPhone has left our facility via UPS.',
  };

  const { results } = await extractBatchWithGemini([email], 'test-gemini-key');
  const result = results.get('msg-gemini')!.shipments[0];

  assert.ok(capturedUrl.includes('key=test-gemini-key'));
  assert.ok(capturedBody.includes('responseSchema'));
  assert.strictEqual(result.status, 'shipped', 'emails never decide delivery');
  assert.strictEqual(result.trackingNumber, '1Z8888888888888888');
  assert.strictEqual(result.carrier, 'UPS');
  assert.strictEqual(result.merchant, 'Apple');
  assert.strictEqual(result.itemSummary, 'iPhone 16 Pro Max 256GB Desert Titanium');
  assert.strictEqual(result.latestLocation, 'Louisville, KY');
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

  const { results: resultMap } = await extractBatchWithGemini(emails, 'dummy-key');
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

