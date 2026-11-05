import { test, afterEach } from 'node:test';
import assert from 'node:assert';
import { displayTz, wallClockToIso, utcStampToIso, formatShortTime, formatAge } from '../src/time.ts';

const originalTz = process.env.TZ;
const originalDisplayTz = process.env.DISPLAY_TZ;

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
  if (originalDisplayTz === undefined) delete process.env.DISPLAY_TZ;
  else process.env.DISPLAY_TZ = originalDisplayTz;
});

test('wallClockToIso reads a zone-less time in the named zone, across DST', () => {
  // Europe/Prague is +01:00 in November and +02:00 in July
  assert.strictEqual(wallClockToIso('2026-11-03 08:53', 'Europe/Prague'), '2026-11-03T07:53:00.000Z');
  assert.strictEqual(wallClockToIso('2026-07-03 08:53', 'Europe/Prague'), '2026-07-03T06:53:00.000Z');
  // Seconds and the "T" form are both accepted; a zero-offset zone formats as bare "GMT"
  assert.strictEqual(wallClockToIso('2026-11-03T08:53:42', 'UTC'), '2026-11-03T08:53:42.000Z');
  assert.strictEqual(wallClockToIso('2026-11-03 08:53', 'Asia/Tokyo'), '2026-11-02T23:53:00.000Z');
  // A value that states its own zone is taken at face value, whatever the display zone is
  assert.strictEqual(wallClockToIso('2026-10-24T15:30:00Z', 'Europe/Prague'), '2026-10-24T15:30:00.000Z');
  assert.strictEqual(wallClockToIso('2026-11-03T13:38:42+01:00', 'Asia/Tokyo'), '2026-11-03T12:38:42.000Z');
  assert.strictEqual(wallClockToIso('not a time', 'UTC'), undefined);
  assert.strictEqual(wallClockToIso(undefined, 'UTC'), undefined);
});

test('wallClockToIso does not depend on the process timezone', () => {
  // The bug this guards: `new Date("2026-11-03 08:53")` is parsed in the *host* zone, so Render
  // (UTC) and a CET laptop stored the same carrier event an hour apart.
  process.env.TZ = 'UTC';
  const asUtcHost = wallClockToIso('2026-11-03 08:53', 'Europe/Prague');
  process.env.TZ = 'Asia/Tokyo';
  const asTokyoHost = wallClockToIso('2026-11-03 08:53', 'Europe/Prague');
  assert.strictEqual(asUtcHost, '2026-11-03T07:53:00.000Z');
  assert.strictEqual(asTokyoHost, asUtcHost);
});

test('utcStampToIso reads 17TRACK F*Time stamps as UTC', () => {
  assert.strictEqual(utcStampToIso('2026-11-05 16:47:03'), '2026-11-05T16:47:03.000Z');
  assert.strictEqual(utcStampToIso('2026-11-03 17:43'), '2026-11-03T17:43:00.000Z');
  assert.strictEqual(utcStampToIso(''), undefined);
  assert.strictEqual(utcStampToIso(null), undefined);
});

test('formatShortTime renders in the display zone, not the host zone', () => {
  const iso = '2026-11-05T16:27:00.000Z';
  assert.strictEqual(formatShortTime(iso, 'UTC'), '05 Nov, 16:27');
  // The email the dashboard used to label 16:27 really arrived at 17:27 local
  assert.strictEqual(formatShortTime(iso, 'Europe/Prague'), '05 Nov, 17:27');
  assert.strictEqual(formatShortTime(null), '');
  assert.strictEqual(formatShortTime('nonsense'), '');
});

test('displayTz honours DISPLAY_TZ and falls back to Europe/Prague', () => {
  delete process.env.DISPLAY_TZ;
  assert.strictEqual(displayTz(), 'Europe/Prague');
  process.env.DISPLAY_TZ = 'UTC';
  assert.strictEqual(displayTz(), 'UTC');
});

test('formatAge reports freshness in minutes, hours, then days', () => {
  const now = Date.parse('2026-11-05T17:00:00Z');
  assert.strictEqual(formatAge('2026-11-05T16:59:30Z', now), 'just now');
  assert.strictEqual(formatAge('2026-11-05T16:51:00Z', now), '9m ago');
  assert.strictEqual(formatAge('2026-11-05T14:00:00Z', now), '3h ago');
  assert.strictEqual(formatAge('2026-11-03T17:00:00Z', now), '2d ago');
  assert.strictEqual(formatAge(null, now), '');
});
