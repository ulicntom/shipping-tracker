import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { encryptPayload, decryptPayload } from '../src/crypto.ts';

const originalKey = process.env.TOKEN_ENCRYPTION_KEY;
function restoreKey(): void {
  if (originalKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalKey;
}

beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
});

afterEach(restoreKey);

test('encryptPayload produces compact 3-part format and does not leak plaintext', () => {
  const data = { secret: 'top-secret-tokens-12345' };
  const encrypted = encryptPayload(data);

  const parts = encrypted.split(':');
  assert.strictEqual(parts.length, 3, 'Payload must be iv:tag:ciphertext');
  assert.ok(!encrypted.includes('top-secret'), 'Must not contain plaintext');
});

test('decryptPayload restores original object', () => {
  const original = { accessToken: 'acc-1', refreshToken: 'ref-1', expiresAtMs: 123456789 };
  const encrypted = encryptPayload(original);
  const decrypted = decryptPayload<typeof original>(encrypted);

  assert.deepStrictEqual(decrypted, original);
});

test('decryptPayload throws on tampered ciphertext or wrong key', () => {
  const original = { foo: 'bar' };
  const encrypted = encryptPayload(original);
  const parts = encrypted.split(':');

  // Tamper with ciphertext
  const tamperedCiphertext = parts[2].slice(0, -2) + (parts[2].endsWith('a') ? 'b' : 'a');
  const tampered = `${parts[0]}:${parts[1]}:${tamperedCiphertext}`;

  assert.throws(() => {
    decryptPayload(tampered);
  });

  // Try with different key
  process.env.TOKEN_ENCRYPTION_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  assert.throws(() => {
    decryptPayload(encrypted);
  });
});
