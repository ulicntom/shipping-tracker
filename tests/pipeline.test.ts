import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, getAllPackages, isEmailProcessed } from '../src/db.ts';
import { ingestEmails, selectShipments } from '../src/pipeline.ts';
import type { ParsedEmail } from '../src/types.ts';

const originalFetch = globalThis.fetch;
const originalKey = process.env.GEMINI_API_KEY;
const originalMode = process.env.EXTRACTION_MODE;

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
  if (originalMode === undefined) delete process.env.EXTRACTION_MODE;
  else process.env.EXTRACTION_MODE = originalMode;
});

test('selectShipments uses regex when there is no Gemini result', () => {
  const shipments = selectShipments(upsEmail, undefined);
  assert.strictEqual(shipments.length, 1);
  assert.strictEqual(shipments[0].trackingNumber, '1Z12345E0205271688');
  assert.strictEqual(shipments[0].carrier, 'UPS');
});

test('selectShipments trusts a Gemini "not shipping" verdict instead of falling back to regex', () => {
  const shipments = selectShipments(upsEmail, { gmailMessageId: 'msg-ups', isShipping: false, shipments: [] });
  assert.deepStrictEqual(shipments, []);
});

test('ingestEmails creates no package when Gemini says the email is not shipping', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.EXTRACTION_MODE;
  mockGemini([{ gmailMessageId: 'msg-ups', isShipping: false, shipments: [] }]);

  const reconciled = await ingestEmails([upsEmail]);

  assert.strictEqual(reconciled, 0);
  assert.strictEqual(getAllPackages().length, 0);
  assert.ok(isEmailProcessed('msg-ups'));
});

test('ingestEmails uses regex in EXTRACTION_MODE=regex even with a Gemini key', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.EXTRACTION_MODE = 'regex';
  globalThis.fetch = async () => {
    throw new Error('Gemini must not be called in regex mode');
  };

  const reconciled = await ingestEmails([upsEmail]);

  assert.strictEqual(reconciled, 1);
  const [pkg] = getAllPackages();
  assert.strictEqual(pkg.trackingNumber, '1Z12345E0205271688');
});
