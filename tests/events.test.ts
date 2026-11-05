import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, reconcilePackage, getAllPackages, updatePackageFromCarrier } from '../src/db.ts';
import { parseTrackItem, map17TrackStatus, trackState } from '../src/carrier.ts';
import { renderEventCell, renderDashboardHtml } from '../src/views.ts';
import type { PackageRecord, TrackingCheckpoint } from '../src/types.ts';

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  closeDb();
});

test('map17TrackStatus correctly maps numeric enums and status strings', () => {
  assert.strictEqual(map17TrackStatus(40), 'delivered');
  assert.strictEqual(map17TrackStatus(30), 'out_for_delivery');
  // 35 is "Undelivered" (failed delivery attempt), 20 "Expired", 50 "Alert"
  assert.strictEqual(map17TrackStatus(35), 'exception');
  assert.strictEqual(map17TrackStatus(20), 'exception');
  assert.strictEqual(map17TrackStatus(50), 'exception');
  assert.strictEqual(map17TrackStatus(10), 'shipped');
  assert.strictEqual(map17TrackStatus(0), 'shipped');

  assert.strictEqual(map17TrackStatus('Delivered'), 'delivered');
  assert.strictEqual(map17TrackStatus('Out for delivery'), 'out_for_delivery');
  assert.strictEqual(map17TrackStatus('Ready for pickup'), 'out_for_delivery');
  assert.strictEqual(map17TrackStatus('Alert / Undelivered'), 'exception');
  assert.strictEqual(map17TrackStatus('In transit'), 'shipped');
});

test('parseTrackItem parses a 17TRACK buyer-account list entry', () => {
  const update = parseTrackItem({
    FTrackInfoId: 'id-1',
    FTrackNo: 'CE471904212DE',
    FPackageState: 40,
    FTrackStateType: 2,
    FFirstCarrier: 3221,
    FLastEvent: JSON.stringify({ z: 'Delivered to front door', a: '2026-10-24T15:30:00Z', c: 'Prague', d: 'Czechia' }),
    FCheckpoints: [
      { z: 'Out for delivery', a: '2026-10-24T08:15:00Z', c: 'Prague Hub' },
      { z: 'Arrived at sorting facility', a: '2026-10-23T20:00:00Z', c: 'Nuremberg', d: 'Germany' },
    ],
  });

  assert.strictEqual(update.trackingNumber, 'CE471904212DE');
  assert.strictEqual(update.carrier, 'Czech Post');
  assert.strictEqual(update.status, 'delivered');
  assert.strictEqual(update.latestLocation, 'Prague, Czechia');
  assert.strictEqual(update.lastEventText, 'Delivered to front door');
  assert.strictEqual(update.lastEventTimeIso, '2026-10-24T15:30:00.000Z');

  const checkpoints: TrackingCheckpoint[] = JSON.parse(update.eventsJson!);
  assert.strictEqual(checkpoints.length, 3);
  assert.strictEqual(checkpoints[0].description, 'Delivered to front door');
  assert.strictEqual(checkpoints[1].description, 'Out for delivery');
  assert.strictEqual(checkpoints[2].location, 'Nuremberg, Germany');

  // Archived entries are delivered; malformed event JSON is ignored rather than throwing
  const archived = parseTrackItem({ FTrackNo: 'X123456789', FPackageState: 10, FLastEvent: '{not json' }, { archived: true });
  assert.strictEqual(archived.status, 'delivered');
  assert.strictEqual(archived.lastEventText, undefined);
});

test('parseTrackItem reads the zoned event time, carrier codes and the timed-out flag', () => {
  // Shape copied from a live GetTrackInfoList response
  const update = parseTrackItem({
    FTrackNo: 'LR296447985NL',
    FPackageState: 10,
    FTrackStateType: 2,
    FFirstCarrier: 14044,
    FSecondCarrier: 3221,
    FLastEvent: JSON.stringify({
      a: '2026-11-03 13:38',
      z: 'Import customs clearance complete',
      dd: { d: '2026-11-03', t: '13:38:42', tz: '+01:00' },
    }),
  });
  assert.strictEqual(update.lastEventTimeIso, '2026-11-03T12:38:42.000Z');
  assert.strictEqual(update.carrier, 'PostNL → Czech Post');
  assert.strictEqual(update.status, 'shipped');

  // Same carrier on both legs is shown once; unknown codes are dropped
  assert.strictEqual(parseTrackItem({ FTrackNo: 'A1', FFirstCarrier: 190271, FSecondCarrier: 190271 }).carrier, 'Cainiao');
  assert.strictEqual(parseTrackItem({ FTrackNo: 'A2', FFirstCarrier: 999999, FSecondCarrier: 0 }).carrier, undefined);

  // Timed out (FTrackStateType 3) without delivery is an exception; a delivered one stays delivered
  assert.strictEqual(parseTrackItem({ FTrackNo: 'A3', FPackageState: 10, FTrackStateType: 3 }).status, 'exception');
  assert.strictEqual(parseTrackItem({ FTrackNo: 'A4', FPackageState: 40, FTrackStateType: 3 }).status, 'delivered');
});

test('trackState mirrors the 17TRACK web app: invalid, still searching, or tracked', () => {
  assert.strictEqual(trackState({ FTrackNo: '4037624946', FTrackStateType: 0 }), 'invalid');
  assert.strictEqual(trackState({ FTrackNo: 'LR296447985NL', FTrackStateType: 2 }), 'searching');
  assert.strictEqual(trackState({ FTrackNo: 'CE471904212DE', FTrackStateType: 2, FPackageState: 0 }), 'tracked');
  assert.strictEqual(trackState({ FTrackNo: 'YT2630200704530542', FTrackStateType: 2, FPackageState: 10 }), 'tracked');
});

test('renderEventCell renders empty placeholder, single event, and expandable details', () => {
  // Case 1: Empty
  const emptyPkg: PackageRecord = {
    threadId: 'th-1',
    lastGmailMessageId: 'msg-1',
    merchant: 'Amazon',
    status: 'ordered',
    statusRank: 1,
    updatedAtIso: '2026-10-20T10:00:00Z',
  };
  assert.strictEqual(renderEventCell(emptyPkg), '<span class="muted">-</span>');

  // Case 2: Single event with location and timestamp
  const singlePkg: PackageRecord = {
    threadId: 'th-2',
    lastGmailMessageId: 'msg-2',
    merchant: 'Alza',
    status: 'out_for_delivery',
    statusRank: 3,
    lastEventText: 'Ready for pickup at AlzaBox',
    latestLocation: 'Prague 7',
    lastEventTimeIso: '2026-10-25T11:45:00.000Z',
    updatedAtIso: '2026-10-25T11:45:00.000Z',
  };
  const singleHtml = renderEventCell(singlePkg);
  assert.ok(singleHtml.includes('class="event-cell"'));
  assert.ok(singleHtml.includes('Ready for pickup at AlzaBox'));
  assert.ok(singleHtml.includes('Prague 7'));
  assert.ok(!singleHtml.includes('<details'));

  // Case 3: Multiple checkpoints renders expandable <details>
  const checkpoints: TrackingCheckpoint[] = [
    { timeIso: '2026-10-24T15:30:00Z', description: 'Delivered', location: 'Prague' },
    { timeIso: '2026-10-24T08:00:00Z', description: 'Out for delivery', location: 'Prague' },
  ];
  const multiPkg: PackageRecord = {
    threadId: 'th-3',
    lastGmailMessageId: 'msg-3',
    merchant: 'AliExpress',
    status: 'delivered',
    statusRank: 4,
    lastEventText: 'Delivered',
    latestLocation: 'Prague',
    lastEventTimeIso: '2026-10-24T15:30:00Z',
    eventsJson: JSON.stringify(checkpoints),
    updatedAtIso: '2026-10-24T15:30:00Z',
  };
  const multiHtml = renderEventCell(multiPkg);
  assert.ok(multiHtml.includes('<details class="event-details">'));
  assert.ok(multiHtml.includes('<summary>'));
  assert.ok(multiHtml.includes('<ul class="event-timeline">'));
  assert.ok(multiHtml.includes('Delivered'));
  assert.ok(multiHtml.includes('Out for delivery'));
  assert.ok(multiHtml.includes('class="cp-time"'));
});

test('updatePackageFromCarrier persists last event text, time, and checkpoint history', () => {
  // Insert initial package
  reconcilePackage({
    threadId: 'th-persist-1',
    messageId: 'msg-persist-1',
    receivedAtIso: '2026-10-20T10:00:00Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'LP001234567890',
      merchant: 'AliExpress',
      status: 'shipped',
    },
  });

  const checkpoints: TrackingCheckpoint[] = [
    { timeIso: '2026-10-22T09:00:00Z', description: 'Departed sorting hub', location: 'Liege' },
  ];

  // Update from carrier
  const updated = updatePackageFromCarrier({
    trackingNumber: 'LP001234567890',
    carrier: 'Cainiao',
    status: 'shipped',
    latestLocation: 'Liege, BE',
    lastEventText: 'Departed sorting hub',
    lastEventTimeIso: '2026-10-22T09:00:00Z',
    eventsJson: JSON.stringify(checkpoints),
  });

  assert.strictEqual(updated, true);

  const pkgs = getAllPackages();
  assert.strictEqual(pkgs.length, 1);
  const pkg = pkgs[0];

  assert.strictEqual(pkg.carrier, 'Cainiao');
  assert.strictEqual(pkg.latestLocation, 'Liege, BE');
  assert.strictEqual(pkg.lastEventText, 'Departed sorting hub');
  assert.strictEqual(pkg.lastEventTimeIso, '2026-10-22T09:00:00Z');
  assert.strictEqual(pkg.eventsJson, JSON.stringify(checkpoints));
});

test('updatePackageFromCarrier ignores updates for an earlier handover code', () => {
  // First insert with handover: primary DR4631417236E and alt AP00100104770983
  reconcilePackage({
    threadId: 'th-handover',
    messageId: 'msg-1',
    receivedAtIso: '2026-10-10T10:00:00Z',
    shipment: {
      isShipping: true,
      orderId: 'ORDER-1234',
      trackingNumber: 'AP00100104770983',
      merchant: 'AliExpress',
      status: 'shipped',
    },
  });

  reconcilePackage({
    threadId: 'th-handover',
    messageId: 'msg-2',
    receivedAtIso: '2026-10-12T10:00:00Z',
    shipment: {
      isShipping: true,
      orderId: 'ORDER-1234',
      trackingNumber: 'DR4631417236E',
      merchant: 'AliExpress',
      status: 'shipped',
    },
  });

  // The export-leg code is now an alternate: its (stale) 17TRACK status must not move the package
  const ok = updatePackageFromCarrier({
    trackingNumber: 'AP00100104770983',
    status: 'delivered',
    lastEventText: 'Delivered (stale export-leg status)',
  });
  assert.strictEqual(ok, false);

  const pkgs = getAllPackages();
  assert.strictEqual(pkgs.length, 1);
  assert.strictEqual(pkgs[0].trackingNumber, 'DR4631417236E');
  assert.strictEqual(pkgs[0].status, 'shipped');

  // The live last-mile code still updates it
  assert.strictEqual(updatePackageFromCarrier({ trackingNumber: 'DR4631417236E', status: 'out_for_delivery' }), true);
  assert.strictEqual(getAllPackages()[0].status, 'out_for_delivery');
});

test('parseTrackItem reads a tz-less event in the display zone, not the host zone', () => {
  // Live PostNL shape: `dd.tz` is genuinely null, so 17TRACK gives us no offset at all
  const item = {
    FTrackNo: 'LR296447985NL',
    FPackageState: 10,
    FTrackStateType: 2,
    FLastEvent: JSON.stringify({
      a: '2026-11-03 08:53',
      z: 'The item is on transport to the country of destination',
      dd: { d: '2026-11-03', t: '08:53:00', tz: null },
    }),
  };
  const originalTz = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    const onRender = parseTrackItem(item).lastEventTimeIso;
    process.env.TZ = 'Europe/Prague';
    const onLaptop = parseTrackItem(item).lastEventTimeIso;
    // Was host-dependent: 08:53Z on Render, 07:53Z on a CET machine, for the same event
    assert.strictEqual(onRender, '2026-11-03T07:53:00.000Z');
    assert.strictEqual(onLaptop, onRender);
  } finally {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  }
});

test('parseTrackItem carries 17TRACK\'s own carrier-query time, which is not a data change', () => {
  const update = parseTrackItem({
    FTrackNo: 'YT2630200704530542',
    FPackageState: 10,
    FTrackStateType: 2,
    FCompleteUpdate: '2026-11-05 16:47:03',
    FLastEvent: JSON.stringify({
      a: '2026-11-04 11:09',
      c: 'MAGLOD, BUDAPEST, HU',
      z: 'Arrived at sort facility',
      dd: { d: '2026-11-04', t: '11:09:18', tz: '+01:00' },
    }),
  });
  // FCompleteUpdate is UTC, and it moves even when the carrier reported nothing new
  assert.strictEqual(update.carrierCheckedAtIso, '2026-11-05T16:47:03.000Z');
  assert.strictEqual(update.lastEventTimeIso, '2026-11-04T10:09:18.000Z');
  assert.strictEqual(parseTrackItem({ FTrackNo: 'A1' }).carrierCheckedAtIso, undefined);
});

test('renderEventCell shows the event and location only, never a timestamp', () => {
  const base = { threadId: 'th', lastGmailMessageId: 'msg', merchant: 'MCHOSE', statusRank: 2 } as const;
  const withEvent: PackageRecord = {
    ...base,
    status: 'shipped',
    lastEventText: 'Arrived at sort facility',
    latestLocation: 'MAGLOD, BUDAPEST, HU',
    lastEventTimeIso: '2026-11-04T10:09:18.000Z',
    updatedAtIso: '2026-11-05T16:27:00.000Z',
  };
  const html = renderEventCell(withEvent);
  // Timestamps live in the labelled Times column now, so the event cell carries none at all
  assert.ok(html.includes('Arrived at sort facility'));
  assert.ok(html.includes('MAGLOD, BUDAPEST, HU'));
  assert.ok(!html.includes('11:09'), html);
  // The 17:27 email that touched the row must never appear beside the carrier's event text
  assert.ok(!html.includes('17:27'), html);
});

test('the dashboard reports 17TRACK freshness and the email touch separately', () => {
  const pkg: PackageRecord = {
    threadId: 'th',
    lastGmailMessageId: 'msg',
    merchant: 'AliExpress',
    status: 'shipped',
    statusRank: 2,
    trackingNumber: 'DR4631417236E',
    lastEventText: 'Import customs clearance complete',
    lastEventTimeIso: '2026-11-03T12:38:42.000Z',
    carrierCheckedAtIso: '2026-11-05T14:41:12.000Z',
    updatedAtIso: '2026-11-05T16:27:00.000Z',
  };
  const html = renderDashboardHtml([pkg], true);
  const cell = (h: string) => h.slice(h.indexOf('<div class="times-cell">'), h.indexOf('</tr>'));
  // Each timestamp names itself, so no column header has to be read to decode the row
  assert.ok(html.includes('>event</span><span>03 Nov, 13:38'), cell(html));
  assert.ok(html.includes('>checked</span><span>2h ago') || /checked<\/span><span>\d+[hmd] ago/.test(html), cell(html));
  // The email is named as an email, at its real local time, instead of looking like carrier data
  assert.ok(html.includes('>email</span><span>05 Nov, 17:27'), cell(html));
  assert.ok(html.includes('Times in Europe/Prague'));

  // A quiet row (nothing but the carrier event) gets no email line at all
  const quiet = { ...pkg, updatedAtIso: pkg.lastEventTimeIso! };
  assert.ok(!renderDashboardHtml([quiet], true).includes('>email</span>'));

  // Never queried yet: say so plainly rather than leaving the line out
  const fresh = { ...pkg, carrierCheckedAtIso: null };
  assert.ok(renderDashboardHtml([fresh], true).includes('>checked</span><span class="muted">not yet'));

  // Delivered codes are archived at 17TRACK and never queried again, so "checked" is meaningless
  const done: PackageRecord = { ...pkg, status: 'delivered', statusRank: 4, carrierCheckedAtIso: null };
  const deliveredHtml = renderDashboardHtml([done], true);
  assert.ok(!deliveredHtml.includes('not yet'), deliveredHtml.slice(deliveredHtml.indexOf('Delivered (')));
  assert.ok(deliveredHtml.includes('>updated</span><span>05 Nov, 17:27'), cell(deliveredHtml));
});
