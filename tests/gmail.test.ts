import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  saveTokens,
  getTokens,
  markEmailProcessed,
  isEmailProcessed,
} from '../src/db.ts';
import {
  cleanHtml,
  MAX_EMAIL_TEXT_CHARS,
  extractUrlIdentifiers,
  extractMimeBodies,
  getValidAccessToken,
  fetchUnreadShippingEmails,
} from '../src/gmail.ts';
import type { GmailMessagePart, GmailMessageResponse } from '../src/gmail.ts';

const originalFetch = globalThis.fetch;
const originalKey = process.env.TOKEN_ENCRYPTION_KEY;
function restoreKey(): void {
  if (originalKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalKey;
}

beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  initDb(':memory:');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeDb();
  restoreKey();
});

test('cleanHtml strips script, style, head, svg blocks and decodes entities', () => {
  const html = `
    <html>
      <head>
        <title>Order Update</title>
        <style>body { font-family: sans-serif; } .tracking { color: blue; }</style>
      </head>
      <body>
        <svg width="100" height="100"><circle cx="50" cy="50" r="40" /></svg>
        <script>console.log("tracker script");</script>
        <h1>Shipment &amp; Tracking</h1>
        <p>Your package has shipped!<br/>Carrier: UPS &quot;Ground&quot;</p>
        <p>Tracking: &lt;1Z9999999999999999&gt;&nbsp;&apos;Fast&apos;</p>
      </body>
    </html>
  `;

  const cleaned = cleanHtml(html);
  assert.ok(!cleaned.includes('Order Update'), 'head content should be removed');
  assert.ok(!cleaned.includes('font-family'), 'style content should be removed');
  assert.ok(!cleaned.includes('circle cx'), 'svg content should be removed');
  assert.ok(!cleaned.includes('tracker script'), 'script content should be removed');
  assert.ok(!cleaned.includes('<h1'), 'HTML tags should be stripped');
  assert.ok(!cleaned.includes('<br'), 'HTML tags should be stripped');

  assert.ok(cleaned.includes('Shipment & Tracking'), 'entities decoded');
  assert.ok(cleaned.includes('Carrier: UPS "Ground"'), 'quotes decoded');
  assert.ok(cleaned.includes('Tracking: <1Z9999999999999999>'), 'brackets decoded');
  assert.ok(cleaned.includes("'Fast'"), 'apostrophe decoded');
});

test('cleanHtml collapses multiple blank lines and cuts the text at MAX_EMAIL_TEXT_CHARS', () => {
  const longText = 'A'.repeat(MAX_EMAIL_TEXT_CHARS + 2000);
  const html = `<p>${longText}</p><br><br><br><br><p>End</p>`;
  const cleaned = cleanHtml(html);

  assert.strictEqual(cleaned.length, MAX_EMAIL_TEXT_CHARS);
  assert.strictEqual(cleaned.slice(0, 5), 'AAAAA');
});

test('cleanHtml decodes named and numeric entities', () => {
  const cleaned = cleanHtml('<p>13:20&ndash;15:20 &copy; 2024 &hellip; caf&#233; &#x20AC;5 &bdquo;x&ldquo; &unknownthing;</p>');
  assert.strictEqual(cleaned, '13:20–15:20 © 2024 … café €5 „x“ &unknownthing;');
});

test('cleanHtml removes &zwnj; padding and other invisible characters', () => {
  const padding = '&zwnj; '.repeat(90);
  const cleaned = cleanHtml(`<p>Vážený zákazníku,${padding}English version follows</p><p>a\u200Bb\uFEFFc&shy;d</p>`);
  assert.ok(!cleaned.includes('&zwnj;'));
  assert.ok(!/[\u200B-\u200F\uFEFF\u00AD]/.test(cleaned));
  assert.strictEqual(cleaned, 'Vážený zákazníku, English version follows\nabcd');
});

test('cleanHtml keeps the link data block even when the email text is cut', () => {
  const html = `<p>${'Lorem ipsum dolor sit amet. '.repeat(600)}</p><a href="https://track.example/?trackingNumber=AP00100104267837&orderId=3077428918307671">Track</a>`;
  const cleaned = cleanHtml(html);
  const [text, links] = cleaned.split('\n[Extracted Link Data]');
  assert.ok(text.length <= MAX_EMAIL_TEXT_CHARS);
  assert.ok(links?.includes('Tracking: AP00100104267837'), 'link-only code survives the cut');
  assert.ok(links?.includes('Order ID: 3077428918307671'));
});

test('extractMimeBodies recursively decodes text/plain and text/html', () => {
  const plainText = 'Order dispatched via FedEx.';
  const htmlText = '<p>Order dispatched via <strong>FedEx</strong>.</p>';

  const part: GmailMessagePart = {
    mimeType: 'multipart/mixed',
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          {
            mimeType: 'text/plain',
            body: {
              size: plainText.length,
              data: Buffer.from(plainText).toString('base64url'),
            },
          },
          {
            mimeType: 'text/html',
            body: {
              size: htmlText.length,
              data: Buffer.from(htmlText).toString('base64url'),
            },
          },
        ],
      },
    ],
  };

  const extracted = extractMimeBodies(part);
  assert.deepStrictEqual(extracted.plain, [plainText]);
  assert.deepStrictEqual(extracted.html, [htmlText]);
});

test('getValidAccessToken returns cached token if > 60 seconds remain', async () => {
  saveTokens({
    accessToken: 'valid-access-token',
    refreshToken: 'refresh-token',
    expiresAtMs: Date.now() + 120000, // 2 minutes remaining
  });

  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called');
  };

  const token = await getValidAccessToken('client-id', 'client-secret');
  assert.strictEqual(token, 'valid-access-token');
  assert.strictEqual(fetchCalled, false);
});

test('getValidAccessToken refreshes token when expired or < 60 seconds remain', async () => {
  saveTokens({
    accessToken: 'expiring-access-token',
    refreshToken: 'my-refresh-token',
    expiresAtMs: Date.now() + 30000, // 30 seconds remaining (within 60s threshold)
  });

  let capturedUrl = '';
  let capturedBody = '';

  globalThis.fetch = async (url, options) => {
    capturedUrl = String(url);
    capturedBody = String(options?.body);
    return new Response(
      JSON.stringify({
        access_token: 'fresh-access-token-999',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const token = await getValidAccessToken('my-client-id', 'my-client-secret');
  assert.strictEqual(token, 'fresh-access-token-999');
  assert.strictEqual(capturedUrl, 'https://oauth2.googleapis.com/token');
  assert.ok(capturedBody.includes('grant_type=refresh_token'));
  assert.ok(capturedBody.includes('client_id=my-client-id'));
  assert.ok(capturedBody.includes('refresh_token=my-refresh-token'));

  // Verify SQLite was updated with refreshed token
  const updatedTokens = getTokens();
  assert.ok(updatedTokens);
  assert.strictEqual(updatedTokens.accessToken, 'fresh-access-token-999');
  assert.strictEqual(updatedTokens.refreshToken, 'my-refresh-token');
  assert.ok(updatedTokens.expiresAtMs > Date.now() + 3500000);
});

test('getValidAccessToken throws if no tokens exist in database and no GMAIL_REFRESH_TOKEN env var', async () => {
  const originalEnv = process.env.GMAIL_REFRESH_TOKEN;
  delete process.env.GMAIL_REFRESH_TOKEN;
  try {
    await assert.rejects(
      async () => {
        await getValidAccessToken('client-id', 'client-secret');
      },
      {
        name: 'Error',
        message: /No OAuth tokens found in database/,
      }
    );
  } finally {
    process.env.GMAIL_REFRESH_TOKEN = originalEnv;
  }
});

test('getValidAccessToken auto-bootstraps from process.env.GMAIL_REFRESH_TOKEN when database is empty', async () => {
  const originalEnv = process.env.GMAIL_REFRESH_TOKEN;
  process.env.GMAIL_REFRESH_TOKEN = 'bootstrap-refresh-token-123';

  let capturedBody = '';
  globalThis.fetch = async (url, options) => {
    capturedBody = String(options?.body);
    return new Response(
      JSON.stringify({
        access_token: 'bootstrapped-access-token-456',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    const token = await getValidAccessToken('boot-client', 'boot-secret');
    assert.strictEqual(token, 'bootstrapped-access-token-456');
    assert.ok(capturedBody.includes('refresh_token=bootstrap-refresh-token-123'));

    // Verify token was saved to SQLite database
    const saved = getTokens();
    assert.ok(saved);
    assert.strictEqual(saved.accessToken, 'bootstrapped-access-token-456');
    assert.strictEqual(saved.refreshToken, 'bootstrap-refresh-token-123');
  } finally {
    process.env.GMAIL_REFRESH_TOKEN = originalEnv;
  }
});

test('fetchUnreadShippingEmails queries Gmail, skips processed emails, and extracts content', async () => {
  // Mark msg-1 as already processed
  markEmailProcessed('msg-1', new Date().toISOString(), true);

  const mockDetailMsg2: GmailMessageResponse = {
    id: 'msg-2',
    threadId: 'thread-2',
    internalDate: String(Date.parse('2026-11-02T10:30:00.000Z')),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'Subject', value: 'Your Amazon.com order has shipped!' },
        { name: 'From', value: 'auto-confirm@amazon.com' },
      ],
      parts: [
        {
          mimeType: 'text/plain',
          // Long plain text (>= 100 characters)
          body: {
            size: 110,
            data: Buffer.from(
              'Your package with tracking number 1Z12345678 has been shipped via UPS Ground. Estimated delivery tomorrow by 8 PM.'
            ).toString('base64url'),
          },
        },
      ],
    },
  };

  const mockDetailMsg3: GmailMessageResponse = {
    id: 'msg-3',
    threadId: 'thread-3',
    internalDate: String(Date.parse('2026-11-02T11:00:00.000Z')),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'subject', value: 'DHL Express: Shipment on its way' },
        { name: 'FROM', value: 'support@dhl.com' },
      ],
      parts: [
        {
          mimeType: 'text/plain',
          // Short plain text (< 100 characters) -> triggers HTML fallback
          body: {
            size: 20,
            data: Buffer.from('Short snippet').toString('base64url'),
          },
        },
        {
          mimeType: 'text/html',
          body: {
            size: 150,
            data: Buffer.from(
              '<head><style>.a{color:red}</style></head><body><h1>Tracking update</h1><p>Waybill: 987654321<br/>Delivery in progress.</p></body>'
            ).toString('base64url'),
          },
        },
      ],
    },
  };

  const requestedUrls: string[] = [];

  globalThis.fetch = async (url) => {
    const urlStr = String(url);
    requestedUrls.push(urlStr);

    if (urlStr.includes('/messages?q=')) {
      return new Response(
        JSON.stringify({
          messages: [{ id: 'msg-1', threadId: 'thread-1' }, { id: 'msg-2', threadId: 'thread-2' }, { id: 'msg-3', threadId: 'thread-3' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr.includes('/messages/msg-2')) {
      return new Response(JSON.stringify(mockDetailMsg2), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlStr.includes('/messages/msg-3')) {
      return new Response(JSON.stringify(mockDetailMsg3), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected request to ${urlStr}`);
  };

  const afterEpoch = 1793616000;
  const emails = await fetchUnreadShippingEmails('fake-token', afterEpoch);

  // Verify search query URL format
  const listRequest = requestedUrls.find((u) => u.includes('/messages?q='));
  assert.ok(listRequest, 'list request was made');
  const query = new URL(listRequest).searchParams.get('q') ?? '';
  assert.ok(query.startsWith('after:1793616000 (shipped OR tracking OR '), query);
  assert.ok(query.includes(' OR zásilka OR '), 'Czech keywords are searched too');

  // msg-1 was already marked processed, so only msg-2 and msg-3 were fetched
  assert.strictEqual(emails.length, 2);
  assert.strictEqual(emails[0].gmailMessageId, 'msg-2');
  assert.strictEqual(emails[0].subject, 'Your Amazon.com order has shipped!');
  assert.strictEqual(emails[0].sender, 'auto-confirm@amazon.com');
  assert.strictEqual(emails[0].receivedAtIso, '2026-11-02T10:30:00.000Z');
  assert.ok(emails[0].cleanBody.includes('1Z12345678'), 'used plain text when >= 100 chars');

  assert.strictEqual(emails[1].gmailMessageId, 'msg-3');
  assert.strictEqual(emails[1].subject, 'DHL Express: Shipment on its way');
  assert.strictEqual(emails[1].sender, 'support@dhl.com');
  assert.ok(emails[1].cleanBody.includes('Waybill: 987654321'), 'used cleaned html when plain text < 100 chars');
  assert.ok(!emails[1].cleanBody.includes('<style>'), 'html cleaned');
  // Fetching does not mark anything: the pipeline does that once an email is extracted
  assert.strictEqual(isEmailProcessed('msg-2'), false);
});

test('extractUrlIdentifiers extracts AliExpress and Uniqlo tracking numbers and order IDs from links', () => {
  const html = `
    <div>
      <p>Your package has an update.</p>
      <a href="https://www.aliexpress.com/ssr/300002636/yzDkkRQK5D?o_ids=3077428918307671&tracelog=rowan">Track on AliExpress</a>
      <a href="https://www.cpost.cz/sledovani-zasilky?parcelNumbers=DR4631417236E">Česká pošta</a>
    </div>
  `;

  const pairs = extractUrlIdentifiers(html);
  assert.ok(pairs.some((p) => p.orderId === '3077428918307671'));
  assert.ok(pairs.some((p) => p.trackingNumber === 'DR4631417236E'));

  const cleaned = cleanHtml(html);
  assert.ok(cleaned.includes('Order ID: 3077428918307671'), 'Cleaned text must include extracted order ID');
  assert.ok(cleaned.includes('Tracking: DR4631417236E'), 'Cleaned text must include extracted tracking number');
});

test('the link-data block is one line for one link and one line per link for several', () => {
  const link = (order: string, code: string) => `<a href="https://shop.example/track?orderId=${order}&trackNumber=${code}">track</a>`;
  assert.strictEqual(
    cleanHtml(`<p>Shipped</p>${link('A1111111', 'LP00111111111')}`),
    'Shipped\ntrack\n[Extracted Link Data] Order ID: A1111111 Tracking: LP00111111111'
  );
  assert.strictEqual(
    cleanHtml(`<p>Shipped</p>${link('A1111111', 'LP00111111111')}${link('B2222222', 'LP00222222222')}`),
    'Shipped\ntracktrack\n[Extracted Link Data]\n' +
      '[Package #1] Order ID: A1111111 Tracking: LP00111111111\n[Package #2] Order ID: B2222222 Tracking: LP00222222222'
  );
  assert.strictEqual(cleanHtml('<p>No links here</p>'), 'No links here');
});
