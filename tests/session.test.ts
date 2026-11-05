import { test } from 'node:test';
import assert from 'node:assert';
import {
  SESSION_TTL_MS,
  issueSessionToken,
  passwordMatches,
  readCookie,
  shouldRenewSession,
  verifySessionToken,
} from '../src/session.ts';

const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);

test('a session token verifies until it expires', () => {
  const token = issueSessionToken('pw', NOW);
  assert.strictEqual(verifySessionToken(token, 'pw', NOW), NOW + SESSION_TTL_MS);
  assert.strictEqual(verifySessionToken(token, 'pw', NOW + SESSION_TTL_MS - 1), NOW + SESSION_TTL_MS);
  assert.strictEqual(verifySessionToken(token, 'pw', NOW + SESSION_TTL_MS), null);
});

test('a session token is rejected after a password change or tampering', () => {
  const token = issueSessionToken('pw', NOW);
  assert.strictEqual(verifySessionToken(token, 'other', NOW), null);

  // Pushing the expiry out invalidates the signature
  const [, sig] = token.split('.');
  assert.strictEqual(verifySessionToken(`${NOW + 10 * SESSION_TTL_MS}.${sig}`, 'pw', NOW), null);

  for (const junk of [undefined, '', '.', 'abc', '123', '123.', 'x.y', `${NOW + 1000}.short`]) {
    assert.strictEqual(verifySessionToken(junk, 'pw', NOW), null, String(junk));
  }
});

test('a session is renewed only past half its lifetime', () => {
  assert.strictEqual(shouldRenewSession(NOW + SESSION_TTL_MS, NOW), false);
  assert.strictEqual(shouldRenewSession(NOW + SESSION_TTL_MS / 2 + 1, NOW), false);
  assert.strictEqual(shouldRenewSession(NOW + SESSION_TTL_MS / 2 - 1, NOW), true);
});

test('readCookie finds one cookie among several', () => {
  assert.strictEqual(readCookie('a=1; st_session=123.abc; b=2', 'st_session'), '123.abc');
  assert.strictEqual(readCookie('xst_session=1', 'st_session'), undefined);
  assert.strictEqual(readCookie(undefined, 'st_session'), undefined);
});

test('passwordMatches compares exactly', () => {
  assert.ok(passwordMatches('hunter2', 'hunter2'));
  assert.ok(!passwordMatches('hunter', 'hunter2'));
  assert.ok(!passwordMatches('', 'hunter2'));
});
