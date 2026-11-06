import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  getDb,
  getTokens,
  saveTokens,
  isEmailProcessed,
  markEmailProcessed,
} from '../src/db.ts';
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
  closeDb();
  restoreKey();
});

test('db initializes all three required tables', () => {
  const db = getDb();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all() as Array<{ name: string }>;
  const tableNames = tables.map((t) => t.name);

  assert.ok(tableNames.includes('auth_tokens'), 'auth_tokens table should exist');
  assert.ok(tableNames.includes('processed_emails'), 'processed_emails table should exist');
  assert.ok(tableNames.includes('packages'), 'packages table should exist');
});

test('getTokens returns null when empty', () => {
  const tokens = getTokens();
  assert.strictEqual(tokens, null);
});

test('saveTokens encrypts tokens at rest and getTokens retrieves them', () => {
  const initialTokens = {
    accessToken: 'test-access-token-123',
    refreshToken: 'test-refresh-token-456',
    expiresAtMs: Date.now() + 3600000,
  };

  saveTokens(initialTokens);

  // Verify raw database row is encrypted
  const db = getDb();
  const rawRow = db.prepare('SELECT * FROM auth_tokens WHERE id = 1').get() as {
    id: number;
    encrypted_payload: string;
    expires_at_ms: number;
  };

  assert.ok(rawRow, 'raw row must exist');
  assert.strictEqual(rawRow.id, 1);
  assert.ok(!rawRow.encrypted_payload.includes('test-access-token-123'), 'access token must not be plaintext');
  assert.ok(!rawRow.encrypted_payload.includes('test-refresh-token-456'), 'refresh token must not be plaintext');

  // Verify getTokens decrypts correctly
  const loadedTokens = getTokens();
  assert.ok(loadedTokens);
  assert.strictEqual(loadedTokens.accessToken, initialTokens.accessToken);
  assert.strictEqual(loadedTokens.refreshToken, initialTokens.refreshToken);
  assert.strictEqual(loadedTokens.expiresAtMs, initialTokens.expiresAtMs);
});

test('saveTokens updates existing row without creating duplicates', () => {
  saveTokens({
    accessToken: 'token-1',
    refreshToken: 'refresh-1',
    expiresAtMs: 1000,
  });

  saveTokens({
    accessToken: 'token-2',
    refreshToken: 'refresh-2',
    expiresAtMs: 2000,
  });

  const db = getDb();
  const countRow = db.prepare('SELECT COUNT(*) as count FROM auth_tokens').get() as { count: number };
  assert.strictEqual(countRow.count, 1);

  const tokens = getTokens();
  assert.ok(tokens);
  assert.strictEqual(tokens.accessToken, 'token-2');
  assert.strictEqual(tokens.refreshToken, 'refresh-2');
  assert.strictEqual(tokens.expiresAtMs, 2000);
});

test('isEmailProcessed and markEmailProcessed track processed status', () => {
  const messageId = 'gmail-msg-001';
  assert.strictEqual(isEmailProcessed(messageId), false);

  const isoTime = new Date().toISOString();
  markEmailProcessed(messageId, isoTime, true);

  assert.strictEqual(isEmailProcessed(messageId), true);

  const db = getDb();
  const row = db
    .prepare('SELECT * FROM processed_emails WHERE gmail_message_id = ?')
    .get(messageId) as { gmail_message_id: string; received_at_iso: string; is_shipping: number };

  assert.strictEqual(row.gmail_message_id, messageId);
  assert.strictEqual(row.received_at_iso, isoTime);
  assert.strictEqual(row.is_shipping, 1);
});

test('packages table supports package persistence', () => {
  const db = getDb();
  const insertStmt = db.prepare(`
    INSERT INTO packages (
      thread_id, tracking_number, carrier, merchant, item_summary, status, updated_at_iso
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  insertStmt.run(
    'thread-100',
    '1Z9999999999999999',
    'UPS',
    'Amazon',
    'Mechanical Keyboard',
    'shipped',
    '2026-11-02T12:00:00.000Z'
  );

  const pkg = db.prepare('SELECT * FROM packages WHERE tracking_number = ?').get('1Z9999999999999999') as {
    tracking_number: string;
    carrier: string;
    merchant: string;
  };

  assert.ok(pkg);
  assert.strictEqual(pkg.carrier, 'UPS');
  assert.strictEqual(pkg.merchant, 'Amazon');
});
