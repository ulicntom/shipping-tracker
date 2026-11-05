import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { encryptPayload, decryptPayload } from './crypto.ts';
import type { OAuthTokens, PackageRecord, ExtractedShipment, PackageStatus, CarrierWebhookUpdate } from './types.ts';
import { STATUS_RANKS } from './types.ts';
import {
  INVALID_ORDER_WORDS,
  INVALID_TRACKING_WORDS,
  isCourierName,
  isMerchantCompatible,
  isValidOrderId,
  isValidTrackingNumber,
  sameOrderId,
  choosePrimaryTracking,
} from './rules.ts';

// ---------------------------------------------------------------------------
// Connection & schema
// ---------------------------------------------------------------------------

let currentDb: DatabaseSync | null = null;

/** Columns added after the first release; older databases get them via ALTER TABLE on startup. */
const PACKAGE_COLUMN_MIGRATIONS: Array<[name: string, definition: string]> = [
  ['thread_id', "TEXT DEFAULT ''"],
  ['last_gmail_message_id', "TEXT DEFAULT ''"],
  ['order_id', 'TEXT'],
  ['alt_tracking_numbers', 'TEXT'],
  ['latest_location', 'TEXT'],
  ['ordered_at_iso', 'TEXT'],
  ['updated_at_iso', "TEXT DEFAULT ''"],
  ['estimated_delivery_iso', 'TEXT'],
  ['tracker_registered', 'INTEGER NOT NULL DEFAULT 0'],
  ['is_misc', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_event_text', 'TEXT'],
  ['last_event_time_iso', 'TEXT'],
  ['events_json', 'TEXT'],
  ['carrier_checked_at_iso', 'TEXT'],
  ['is_hidden', 'INTEGER NOT NULL DEFAULT 0'],
  ['misc_pinned', 'INTEGER NOT NULL DEFAULT 0'],
];

export function initDb(dbPath: string = process.env.TRACKER_DB_PATH || 'tracker.sqlite'): DatabaseSync {
  if (currentDb) {
    currentDb.close();
  }

  currentDb = new DatabaseSync(dbPath);

  // Enforce secure permissions (0600) on local SQLite file
  if (dbPath !== ':memory:' && existsSync(dbPath)) {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore in environments where chmod is unsupported
    }
  }

  currentDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS auth_tokens (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      encrypted_payload TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS processed_emails (
      gmail_message_id TEXT PRIMARY KEY,
      received_at_iso TEXT NOT NULL,
      is_shipping INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS extraction_attempts (
      gmail_message_id TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL DEFAULT '',
      last_gmail_message_id TEXT NOT NULL DEFAULT '',
      order_id TEXT,
      tracking_number TEXT,
      alt_tracking_numbers TEXT,
      carrier TEXT,
      merchant TEXT,
      item_summary TEXT,
      status TEXT NOT NULL DEFAULT 'ordered',
      latest_location TEXT,
      ordered_at_iso TEXT,
      updated_at_iso TEXT NOT NULL DEFAULT '',
      estimated_delivery_iso TEXT,
      tracker_registered INTEGER NOT NULL DEFAULT 0,
      is_misc INTEGER NOT NULL DEFAULT 0,
      last_event_text TEXT,
      last_event_time_iso TEXT,
      events_json TEXT,
      carrier_checked_at_iso TEXT,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      misc_pinned INTEGER NOT NULL DEFAULT 0
    );
  `);

  const existingCols = new Set(
    (currentDb.prepare('PRAGMA table_info(packages)').all() as Array<{ name: string }>).map((c) => c.name)
  );
  for (const [name, definition] of PACKAGE_COLUMN_MIGRATIONS) {
    if (!existingCols.has(name)) currentDb.exec(`ALTER TABLE packages ADD COLUMN ${name} ${definition};`);
  }
  // status_rank used to be stored; it is now derived from status (STATUS_RANKS).
  if (existingCols.has('status_rank')) currentDb.exec('ALTER TABLE packages DROP COLUMN status_rank;');

  currentDb.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_packages_tracking
      ON packages(tracking_number)
      WHERE tracking_number IS NOT NULL AND tracking_number != '';

    CREATE INDEX IF NOT EXISTS idx_packages_order_lookup
      ON packages(LOWER(merchant), LOWER(order_id))
      WHERE order_id IS NOT NULL AND order_id != '';

    CREATE INDEX IF NOT EXISTS idx_packages_thread
      ON packages(thread_id);
  `);

  return currentDb;
}

export function getDb(): DatabaseSync {
  return currentDb ?? initDb();
}

export function closeDb(): void {
  if (currentDb) {
    currentDb.close();
    currentDb = null;
  }
}

// ---------------------------------------------------------------------------
// Processed emails & OAuth tokens
// ---------------------------------------------------------------------------

export function isEmailProcessed(id: string): boolean {
  return getDb().prepare('SELECT 1 FROM processed_emails WHERE gmail_message_id = ?').get(id) !== undefined;
}

export function markEmailProcessed(id: string, receivedAtIso: string, isShipping: boolean): void {
  getDb().prepare(`
    INSERT INTO processed_emails (gmail_message_id, received_at_iso, is_shipping)
    VALUES (?, ?, ?)
    ON CONFLICT(gmail_message_id) DO UPDATE SET
      received_at_iso = excluded.received_at_iso,
      is_shipping = excluded.is_shipping
  `).run(id, receivedAtIso, isShipping ? 1 : 0);
}

/** Counts a sync in which Gemini gave no answer for this email; returns the total so far. */
export function recordExtractionAttempt(id: string): number {
  const row = getDb().prepare(`
    INSERT INTO extraction_attempts (gmail_message_id, attempts) VALUES (?, 1)
    ON CONFLICT(gmail_message_id) DO UPDATE SET attempts = attempts + 1
    RETURNING attempts
  `).get(id) as { attempts: number };
  return row.attempts;
}

export function getTokens(): OAuthTokens | null {
  const row = getDb().prepare('SELECT encrypted_payload, expires_at_ms FROM auth_tokens WHERE id = 1').get() as
    | { encrypted_payload: string; expires_at_ms: number }
    | undefined;
  if (!row) return null;

  try {
    const payload = decryptPayload<{ accessToken: string; refreshToken: string }>(row.encrypted_payload);
    return {
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
      expiresAtMs: Number(row.expires_at_ms),
    };
  } catch (err) {
    throw new Error(
      `Failed to decrypt OAuth tokens from database. Verify TOKEN_ENCRYPTION_KEY: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function saveTokens(tokens: OAuthTokens): void {
  const encryptedPayload = encryptPayload({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken });
  getDb().prepare(`
    INSERT INTO auth_tokens (id, encrypted_payload, expires_at_ms)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      encrypted_payload = excluded.encrypted_payload,
      expires_at_ms = excluded.expires_at_ms
  `).run(encryptedPayload, tokens.expiresAtMs);
}

// ---------------------------------------------------------------------------
// Package rows
// ---------------------------------------------------------------------------

interface PackageRow {
  id: number;
  thread_id: string;
  last_gmail_message_id: string;
  order_id: string | null;
  tracking_number: string | null;
  alt_tracking_numbers: string | null;
  carrier: string | null;
  merchant: string | null;
  item_summary: string | null;
  status: PackageStatus;
  latest_location: string | null;
  ordered_at_iso: string | null;
  updated_at_iso: string;
  estimated_delivery_iso: string | null;
  tracker_registered: number;
  is_misc: number;
  last_event_text: string | null;
  last_event_time_iso: string | null;
  events_json: string | null;
  carrier_checked_at_iso: string | null;
  is_hidden: number;
  misc_pinned: number;
}

type PackageFields = Partial<Omit<PackageRow, 'id'>>;

export function parseAltTracking(val?: string | null): string[] {
  if (!val) return [];
  let list: string[];
  try {
    const parsed = JSON.parse(val);
    list = Array.isArray(parsed) ? parsed.map(String) : val.split(',');
  } catch {
    list = val.split(',');
  }
  return Array.from(new Set(list.map((s) => s.trim()).filter((s) => isValidTrackingNumber(s))));
}

export function formatAltTracking(list: string[]): string | null {
  const unique = Array.from(new Set(list.map((s) => s.trim()).filter((s) => isValidTrackingNumber(s))));
  return unique.length > 0 ? JSON.stringify(unique) : null;
}

function toRecord(row: PackageRow): PackageRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    lastGmailMessageId: row.last_gmail_message_id,
    orderId: row.order_id,
    trackingNumber: row.tracking_number,
    altTrackingNumbers: parseAltTracking(row.alt_tracking_numbers),
    carrier: row.carrier,
    merchant: row.merchant,
    itemSummary: row.item_summary,
    status: row.status,
    statusRank: STATUS_RANKS[row.status] ?? 1,
    latestLocation: row.latest_location,
    orderedAtIso: row.ordered_at_iso,
    updatedAtIso: row.updated_at_iso,
    estimatedDeliveryIso: row.estimated_delivery_iso,
    trackerRegistered: Boolean(row.tracker_registered),
    isMisc: Boolean(row.is_misc),
    lastEventText: row.last_event_text,
    lastEventTimeIso: row.last_event_time_iso,
    eventsJson: row.events_json,
    carrierCheckedAtIso: row.carrier_checked_at_iso,
    isHidden: Boolean(row.is_hidden),
    miscPinned: Boolean(row.misc_pinned),
  };
}

function getRow(id: number): PackageRow | undefined {
  return getDb().prepare('SELECT * FROM packages WHERE id = ?').get(id) as unknown as PackageRow | undefined;
}

function queryRows(sql: string, ...params: SQLInputValue[]): PackageRow[] {
  return getDb().prepare(sql).all(...params) as unknown as PackageRow[];
}

/** Column names come from the typed PackageFields keys, never from user input. */
function updateRow(id: number, fields: PackageFields): void {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  getDb()
    .prepare(`UPDATE packages SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...entries.map(([, v]) => v as SQLInputValue), id);
}

function insertRow(fields: PackageFields): number {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  const res = getDb()
    .prepare(`INSERT INTO packages (${entries.map(([k]) => k).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`)
    .run(...entries.map(([, v]) => v as SQLInputValue));
  return Number(res.lastInsertRowid);
}

function trimOrNull(v?: string | null): string | null {
  return v?.trim() ? v.trim() : null;
}

function longer(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return b.length > a.length ? b : a;
}

/** Keeps the existing order ID unless the incoming one is the same order spelled out in full. */
function mergeOrderId(existing: string | null, incoming: string | null): string | null {
  if (!existing) return incoming;
  if (incoming && sameOrderId(existing, incoming) && incoming.length > existing.length) return incoming;
  return existing;
}

// ---------------------------------------------------------------------------
// Identity: which existing package does an email/carrier update belong to?
// ---------------------------------------------------------------------------

/** Primary tracking number (case-insensitive) or a previous/alternate code. */
function findByTracking(tracking: string): PackageRow | undefined {
  return queryRows(
    `SELECT * FROM packages
     WHERE UPPER(tracking_number) = UPPER(?)
        OR alt_tracking_numbers LIKE '%"' || ? || '"%'
     LIMIT 1`,
    tracking,
    tracking
  )[0];
}

function findByOrderId(orderId: string): PackageRow[] {
  return queryRows("SELECT * FROM packages WHERE order_id IS NOT NULL AND order_id != '' ORDER BY id").filter((r) =>
    sameOrderId(r.order_id, orderId)
  );
}

/**
 * The documented match hierarchy after an exact tracking-number lookup:
 *   1. same order ID (see sameOrderId) from a compatible merchant;
 *   2. same Gmail thread, compatible merchant, and no conflicting order ID.
 */
function findMatch(threadId: string, orderId: string | null, merchant: string | null): PackageRow | undefined {
  if (orderId && merchant) {
    const byOrder = findByOrderId(orderId).find((r) => isMerchantCompatible(r.merchant, merchant));
    if (byOrder) return byOrder;
  }
  const thread = threadId.trim();
  if (!thread) return undefined;
  return queryRows('SELECT * FROM packages WHERE thread_id = ? ORDER BY id', thread).find(
    (r) =>
      isMerchantCompatible(r.merchant, merchant) &&
      !(orderId && r.order_id && !sameOrderId(r.order_id, orderId))
  );
}

export interface ReconcileInput {
  threadId: string;
  messageId: string;
  shipment: ExtractedShipment;
  receivedAtIso: string;
}

/**
 * Applies one extracted shipment from an email to the database.
 *
 * Emails create packages, attach tracking numbers, and enrich descriptions. They never set
 * `delivered`; live status comes from 17TRACK (updatePackageFromCarrier).
 *
 * With a tracking number:
 *   - known tracking number → fill in missing details; absorb an untracked duplicate of the same order;
 *   - matching order/thread → attach the tracking number (previous code moves to alt_tracking_numbers,
 *     Misc orders are promoted to Active);
 *   - otherwise → new Active package (`shipped`).
 * Without one:
 *   - matching order/thread → update the description note and location, never the status;
 *   - otherwise → new Misc order (`ordered`, is_misc = 1).
 */
export function reconcilePackage(input: ReconcileInput): PackageRecord {
  const { threadId, messageId, shipment: extracted, receivedAtIso } = input;
  // Extractors sometimes report a carrier code as the order ID (e.g. a Česká pošta email for a
  // UNIQLO parcel). If no tracking number was found and the "order" is a code we already track,
  // it is that parcel's tracking number.
  const shipment =
    !extracted.trackingNumber && extracted.orderId && isValidTrackingNumber(extracted.orderId) && findByTracking(extracted.orderId.trim())
      ? { ...extracted, trackingNumber: extracted.orderId.trim(), orderId: null }
      : extracted;
  const tracking = isValidTrackingNumber(shipment.trackingNumber) ? shipment.trackingNumber!.trim() : null;
  const orderId = isValidOrderId(shipment.orderId) ? shipment.orderId!.trim() : null;
  const merchant = trimOrNull(shipment.merchant);
  const carrier = trimOrNull(shipment.carrier);
  const itemSummary = trimOrNull(shipment.itemSummary);
  const touched = { last_gmail_message_id: messageId, updated_at_iso: receivedAtIso };

  if (tracking) {
    const known = findByTracking(tracking);
    if (known) {
      updateRow(known.id, {
        ...touched,
        order_id: mergeOrderId(known.order_id, orderId),
        merchant: known.merchant || merchant,
        carrier: known.carrier || carrier,
        item_summary: longer(known.item_summary, itemSummary),
      });
      absorbOrderSiblings(known.id, merchant);
      adoptAlternates(known.id, tracking, shipment.altTrackingNumbers);
      return toRecord(getRow(known.id)!);
    }

    const match = findMatch(threadId, orderId, merchant);
    if (match) {
      const codes = trackingCodesOf(match);
      const primary = choosePrimaryTracking([...codes, tracking])!;
      const promote = match.is_misc === 1 || !isValidTrackingNumber(match.tracking_number);
      updateRow(match.id, {
        ...touched,
        tracking_number: primary,
        alt_tracking_numbers: formatAltTracking([...codes, tracking].filter((c) => c !== primary)),
        order_id: mergeOrderId(match.order_id, orderId),
        merchant: match.merchant || merchant,
        carrier: carrier || match.carrier,
        item_summary: match.item_summary || itemSummary,
        tracker_registered: 0,
        ...(promote ? { is_misc: 0, status: 'shipped' as const } : {}),
      });
      absorbOrderSiblings(match.id, merchant);
      adoptAlternates(match.id, tracking, shipment.altTrackingNumbers);
      return toRecord(getRow(match.id)!);
    }

    const id = insertRow({
      ...touched,
      thread_id: threadId || '',
      order_id: orderId,
      tracking_number: tracking,
      carrier,
      merchant,
      item_summary: itemSummary,
      status: 'shipped',
      is_misc: 0,
      tracker_registered: 0,
    });
    adoptAlternates(id, tracking, shipment.altTrackingNumbers);
    return toRecord(getRow(id)!);
  }

  // No tracking number: order confirmation, pickup notice, or status note.
  if (!orderId && !merchant) {
    return {
      threadId,
      lastGmailMessageId: messageId,
      status: 'ordered',
      statusRank: STATUS_RANKS.ordered,
      isMisc: true,
      updatedAtIso: receivedAtIso,
    };
  }

  const match = findMatch(threadId, orderId, merchant);
  if (match) {
    updateRow(match.id, {
      ...touched,
      order_id: mergeOrderId(match.order_id, orderId),
      last_event_text: trimOrNull(shipment.lastEventText) || itemSummary || match.last_event_text,
      item_summary: match.item_summary || itemSummary,
      latest_location: trimOrNull(shipment.latestLocation) || match.latest_location,
    });
    return toRecord(getRow(match.id)!);
  }

  const id = insertRow({
    ...touched,
    thread_id: threadId || '',
    order_id: orderId,
    carrier,
    merchant,
    item_summary: itemSummary,
    status: 'ordered',
    last_event_text: trimOrNull(shipment.lastEventText),
    is_misc: 1,
    tracker_registered: 0,
    ordered_at_iso: receivedAtIso,
  });
  return toRecord(getRow(id)!);
}

// ---------------------------------------------------------------------------
// One-off repair: merge duplicates created by older versions of the matcher (npm run dedupe)
// ---------------------------------------------------------------------------

/** All tracking codes of a row, oldest first (alternates, then the current primary). */
function trackingCodesOf(row: PackageRow): string[] {
  const codes = [...parseAltTracking(row.alt_tracking_numbers)];
  if (isValidTrackingNumber(row.tracking_number)) codes.push(row.tracking_number!.trim());
  return codes;
}

/**
 * Orders rows oldest → newest by activity: the latest carrier event (falling back to the last update
 * when a row has none), ties broken by the last update. Emails touch updated_at_iso, so carrier
 * events are the stronger signal for which code is live.
 */
function compareActivity(a: PackageRow, b: PackageRow): number {
  const key = (r: PackageRow): [string, string] => [r.last_event_time_iso || r.updated_at_iso || '', r.updated_at_iso || ''];
  const [a1, a2] = key(a);
  const [b1, b2] = key(b);
  if (a1 !== b1) return a1 < b1 ? -1 : 1;
  if (a2 !== b2) return a2 < b2 ? -1 : 1;
  return 0;
}

/**
 * Merges `dups` into `target` (one parcel seen under several rows) and deletes them.
 * The main tracking code is `preferredPrimary` when given (an email named it as current), otherwise
 * chosen with choosePrimaryTracking; status, carrier and the carrier
 * event history come from the row that owned that code, so a stale export-leg row (often archived
 * as delivered in 17TRACK) cannot overwrite the live parcel.
 */
function mergeRows(target: PackageRow, dups: PackageRow[], preferredPrimary?: string): void {
  if (dups.length === 0) return;
  const rows = [target, ...dups];
  const byActivity = [...rows].sort(compareActivity);
  const codes: string[] = [];
  for (const code of byActivity.flatMap(trackingCodesOf)) {
    if (!codes.some((c) => c.toUpperCase() === code.toUpperCase())) codes.push(code);
  }
  // An email that names a code as current beats recency
  const preferred = preferredPrimary && codes.find((c) => c.toUpperCase() === preferredPrimary.toUpperCase());
  const primary = preferred || choosePrimaryTracking(codes);
  const isPrimaryOwner = (r: PackageRow) => Boolean(primary && r.tracking_number?.trim().toUpperCase() === primary.toUpperCase());
  const owners = rows.filter(isPrimaryOwner);
  const owner = owners.find((r) => r.last_event_time_iso) ?? owners[0] ?? target;
  // Status: the live code's rows plus manual statuses on untracked rows; rows whose code became an
  // alternate are ignored (their 17TRACK entry is stale or archived)
  const statusRows = rows.filter((r) => isPrimaryOwner(r) || trackingCodesOf(r).length === 0);
  const status = (statusRows.length ? statusRows : [owner])
    .map((r) => r.status)
    .reduce((a, b) => (STATUS_RANKS[b] > STATUS_RANKS[a] ? b : a));

  let merchant = rows.map((r) => r.merchant).find((m) => m && !isCourierName(m)) ?? target.merchant ?? null;
  merchant = merchant || rows.map((r) => r.merchant).find(Boolean) || null;

  const orderId = rows
    .map((r) => r.order_id)
    .filter((o): o is string => isValidOrderId(o))
    .sort((a, b) => b.length - a.length)[0] ?? null;

  const pick = <K extends keyof PackageRow>(key: K): PackageRow[K] | null =>
    owner[key] ?? rows.map((r) => r[key]).find((v) => v !== null && v !== undefined && v !== '') ?? null;

  for (const dup of dups) deletePackage(dup.id);
  const merged: PackageFields = {
    tracking_number: primary,
    alt_tracking_numbers: formatAltTracking(codes.filter((c) => c !== primary)),
    order_id: orderId,
    merchant,
    carrier: pick('carrier'),
    item_summary: rows.map((r) => r.item_summary).reduce((a, b) => longer(a, b), null as string | null),
    status,
    is_misc: primary ? owner.is_misc : Math.min(...rows.map((r) => r.is_misc)),
    tracker_registered: owner.tracker_registered,
    latest_location: pick('latest_location'),
    last_event_text: pick('last_event_text'),
    last_event_time_iso: pick('last_event_time_iso'),
    events_json: pick('events_json'),
    estimated_delivery_iso: pick('estimated_delivery_iso'),
    ordered_at_iso: rows.map((r) => r.ordered_at_iso).filter(Boolean).sort()[0] ?? null,
    thread_id: target.thread_id || pick('thread_id') || '',
  };
  updateRow(target.id, merged);
  Object.assign(target, merged);
}

/**
 * Records codes the email ties to this parcel (e.g. an earlier code only in its tracking link) as
 * alternates, merging in any row that already holds one (such as a code restored from 17TRACK
 * without an order). The email's `primary` code stays the main one: the email names it as current.
 */
function adoptAlternates(id: number, primary: string, alternates: string[] | undefined): void {
  const self = getRow(id)!;
  const alts = (alternates ?? []).filter(
    (a) =>
      isValidTrackingNumber(a) &&
      a.trim().toUpperCase() !== primary.toUpperCase() &&
      a.trim().toLowerCase() !== (self.order_id ?? '').toLowerCase()
  );
  if (alts.length === 0) return;

  for (const alt of alts) {
    const row = getRow(id)!;
    const other = findByTracking(alt);
    if (!other) {
      updateRow(id, { alt_tracking_numbers: formatAltTracking([...parseAltTracking(row.alt_tracking_numbers), alt.trim()]) });
      continue;
    }
    if (other.id === id) continue;
    // A code already held by another order's package is not ours, whatever the extractor said
    const conflictingOrder = row.order_id && other.order_id && !sameOrderId(row.order_id, other.order_id);
    if (conflictingOrder || !isMerchantCompatible(other.merchant, row.merchant)) continue;
    mergeRows(row, [other], primary);
  }

  const row = getRow(id)!;
  const codes = trackingCodesOf(row);
  if (row.tracking_number?.toUpperCase() !== primary.toUpperCase() && codes.some((c) => c.toUpperCase() === primary.toUpperCase())) {
    updateRow(id, {
      tracking_number: primary,
      alt_tracking_numbers: formatAltTracking(codes.filter((c) => c.toUpperCase() !== primary.toUpperCase())),
    });
  }
}

/**
 * One order from one merchant is one parcel: folds every other row with the same order ID
 * (see sameOrderId) and a compatible merchant into `targetId`.
 */
function absorbOrderSiblings(targetId: number, merchant: string | null): void {
  const target = getRow(targetId);
  if (!target?.order_id) return;
  const m = target.merchant || merchant;
  const siblings = findByOrderId(target.order_id).filter(
    (r) => r.id !== target.id && isMerchantCompatible(r.merchant, m)
  );
  mergeRows(target, siblings);
}

/**
 * Scans the whole table and merges rows that are the same package: same tracking number, or the same
 * order (see sameOrderId) from compatible merchants.
 * Not part of the regular sync (reconcilePackage applies these rules to new emails); run it with
 * `npm run dedupe` to repair data created by older versions.
 */
export function deduplicateExistingPackages(): { merged: number } {
  const db = getDb();
  let mergedCount = 0;

  // Clear placeholder identifiers that older extractor versions stored
  const orderWords = [...INVALID_ORDER_WORDS];
  db.prepare(`UPDATE packages SET order_id = NULL WHERE LOWER(order_id) IN (${orderWords.map(() => '?').join(', ')})`)
    .run(...orderWords);
  const trackingWords = [...INVALID_TRACKING_WORDS];
  db.prepare(`UPDATE packages SET tracking_number = NULL WHERE LOWER(tracking_number) IN (${trackingWords.map(() => '?').join(', ')})`)
    .run(...trackingWords);

  const preferring = (field: 'order_id' | 'tracking_number') => (a: PackageRow, b: PackageRow) => {
    if (a[field] && !b[field]) return -1;
    if (!a[field] && b[field]) return 1;
    return STATUS_RANKS[b.status] - STATUS_RANKS[a.status];
  };

  // 1. Same tracking number (case-insensitive)
  const byTracking = new Map<string, PackageRow[]>();
  for (const r of queryRows('SELECT * FROM packages ORDER BY id')) {
    if (!isValidTrackingNumber(r.tracking_number)) continue;
    const key = r.tracking_number!.trim().toUpperCase();
    byTracking.set(key, [...(byTracking.get(key) ?? []), r]);
  }
  for (const group of byTracking.values()) {
    const [target, ...rest] = group.sort(preferring('order_id'));
    const dups = rest.filter(
      (dup) =>
        isMerchantCompatible(target.merchant, dup.merchant) &&
        !(target.order_id && dup.order_id && !sameOrderId(target.order_id, dup.order_id))
    );
    mergeRows(target, dups);
    mergedCount += dups.length;
  }

  // 2. Same order ID (including long-ID prefixes)
  const groups: PackageRow[][] = [];
  for (const r of queryRows('SELECT * FROM packages ORDER BY id')) {
    if (!isValidOrderId(r.order_id)) continue;
    const group = groups.find((g) => sameOrderId(g[0].order_id, r.order_id));
    if (group) group.push(r);
    else groups.push([r]);
  }
  for (const group of groups) {
    const [target, ...rest] = group.sort(preferring('tracking_number'));
    const dups = rest.filter((dup) => isMerchantCompatible(target.merchant, dup.merchant));
    mergeRows(target, dups);
    mergedCount += dups.length;
  }

  return { merged: mergedCount };
}

// ---------------------------------------------------------------------------
// Queries & manual actions
// ---------------------------------------------------------------------------

export function getAllPackages(): PackageRecord[] {
  return queryRows('SELECT * FROM packages ORDER BY updated_at_iso DESC').map(toRecord);
}

export function getPackageById(id: number): PackageRecord | null {
  const row = getRow(id);
  return row ? toRecord(row) : null;
}

/** Active (non-Misc) packages with a tracking number, optionally including delivered ones. */
export function getTrackedPackages(options: { includeDelivered?: boolean } = {}): PackageRecord[] {
  return queryRows(`
    SELECT * FROM packages
    WHERE is_misc = 0
      AND tracking_number IS NOT NULL AND tracking_number != ''
      ${options.includeDelivered ? '' : "AND status != 'delivered'"}
    ORDER BY id ASC
  `).map(toRecord);
}

/** Manual status change from the UI or `npm run revert`. */
export function setPackageStatus(id: number, status: PackageStatus): boolean {
  return (
    getDb()
      .prepare('UPDATE packages SET status = ?, updated_at_iso = ? WHERE id = ?')
      .run(status, new Date().toISOString(), id).changes > 0
  );
}

/** Carrier sync's own demotion/promotion. Never touches `misc_pinned`: that is the user's call. */
export function setPackageMisc(id: number, isMisc: boolean): boolean {
  return (
    getDb()
      .prepare('UPDATE packages SET is_misc = ?, updated_at_iso = ? WHERE id = ?')
      .run(isMisc ? 1 : 0, new Date().toISOString(), id).changes > 0
  );
}

/**
 * Manual move between Active and Manual from the UI. Pins the choice, because carrier sync moves a
 * Misc order back to Active as soon as 17TRACK can track its code — which would undo the move
 * within 30 minutes. The code keeps syncing; it just stops deciding which table the row lives in.
 */
export function setPackageMiscManual(id: number, isMisc: boolean): boolean {
  return (
    getDb()
      .prepare('UPDATE packages SET is_misc = ?, misc_pinned = ?, updated_at_iso = ? WHERE id = ?')
      .run(isMisc ? 1 : 0, isMisc ? 1 : 0, new Date().toISOString(), id).changes > 0
  );
}

/** Hides a row from the dashboard without deleting it. Reversible from the "hidden" section. */
export function setPackageHidden(id: number, hidden: boolean): boolean {
  return (
    getDb()
      .prepare('UPDATE packages SET is_hidden = ?, updated_at_iso = ? WHERE id = ?')
      .run(hidden ? 1 : 0, new Date().toISOString(), id).changes > 0
  );
}

/** Moves the package with this tracking number to Misc (e.g. 17TRACK cannot track it). */
export function markMiscByTracking(trackingNumber: string): boolean {
  const row = findByTracking(trackingNumber);
  return row ? setPackageMisc(row.id, true) : false;
}

/** Restores a hand-made Manual order (a "[misc]"-tagged code) after a cold start, pin included. */
export function markMiscPinnedByTracking(trackingNumber: string): boolean {
  const row = findByTracking(trackingNumber);
  return row ? setPackageMiscManual(row.id, true) : false;
}

/**
 * Assigns a tracking number by hand (UI "+ Track"), promoting a Misc order to Active. A replaced
 * code is kept as an alternate, so sync archives it in 17TRACK ("[moved to X]") instead of it
 * coming back as a separate package after a cold start.
 */
export function setPackageTrackingNumber(id: number, trackingNumber: string): boolean {
  if (!isValidTrackingNumber(trackingNumber)) return false;
  const clean = trackingNumber.trim();
  const owner = findByTracking(clean);
  if (owner && owner.id !== id) return false;
  const row = getRow(id);
  if (!row) return false;
  const alternates = trackingCodesOf(row).filter((c) => c.toUpperCase() !== clean.toUpperCase());
  updateRow(id, {
    tracking_number: clean,
    alt_tracking_numbers: formatAltTracking(alternates),
    is_misc: 0,
    misc_pinned: 0,
    status: 'shipped',
    tracker_registered: 0,
    updated_at_iso: new Date().toISOString(),
  });
  return true;
}

/**
 * Sets a package's order ID by hand (UI "Set order #") and merges it with any other rows of that
 * order, e.g. a code restored from 17TRACK without an order after a cold start.
 */
export function setPackageOrderId(id: number, orderId: string): PackageRecord | null {
  if (!isValidOrderId(orderId) || !getRow(id)) return null;
  updateRow(id, { order_id: orderId.trim(), updated_at_iso: new Date().toISOString() });
  const row = getRow(id)!;
  const siblings = findByOrderId(row.order_id!).filter((r) => r.id !== id && isMerchantCompatible(r.merchant, row.merchant));
  // Merge into the oldest row so the surviving id is stable
  const [target, ...rest] = [row, ...siblings].sort((a, b) => a.id - b.id);
  mergeRows(target, rest);
  return toRecord(getRow(target.id)!);
}

export function deletePackage(id: number): boolean {
  return getDb().prepare('DELETE FROM packages WHERE id = ?').run(id).changes > 0;
}

export function markPackageRegistered(trackingNumber: string): void {
  getDb().prepare('UPDATE packages SET tracker_registered = 1 WHERE tracking_number = ?').run(trackingNumber);
}

// ---------------------------------------------------------------------------
// Carrier (17TRACK) updates
// ---------------------------------------------------------------------------

/** Row fields a carrier update may change. Two columns are deliberately excluded:
 *  `updated_at_iso`, which advances on every sync for a package without a carrier event time, and
 *  `carrier_checked_at_iso`, which advances whenever 17TRACK re-queries the carrier. Neither means
 *  the shipment moved, and counting them would report a change on every quiet sync. */
const CARRIER_FIELDS = [
  'carrier',
  'status',
  'latest_location',
  'last_event_text',
  'last_event_time_iso',
  'events_json',
  'estimated_delivery_iso',
] as const satisfies ReadonlyArray<keyof PackageRow>;

/**
 * Applies a live carrier update, reporting whether it moved anything. `unmatched` means no package
 * owns this code as its main number; `unchanged` means 17TRACK sent the data we already had, which
 * is what a stale upstream snapshot looks like.
 */
export function applyCarrierUpdate(update: CarrierWebhookUpdate): 'unmatched' | 'unchanged' | 'changed' {
  const existing = findByTracking(update.trackingNumber);
  if (!existing) return 'unmatched';
  // An earlier/alternate code (e.g. the export leg after a handover) must not drive the package
  if (existing.tracking_number?.trim().toUpperCase() !== update.trackingNumber.trim().toUpperCase()) return 'unmatched';

  const status = existing.status === 'delivered' ? 'delivered' : update.status;
  getDb().prepare(`
    UPDATE packages SET
      carrier = COALESCE(NULLIF(?, ''), carrier),
      status = ?,
      latest_location = COALESCE(NULLIF(?, ''), latest_location),
      last_event_text = COALESCE(NULLIF(?, ''), last_event_text),
      last_event_time_iso = COALESCE(NULLIF(?, ''), last_event_time_iso),
      events_json = COALESCE(NULLIF(?, ''), events_json),
      estimated_delivery_iso = COALESCE(NULLIF(?, ''), estimated_delivery_iso),
      carrier_checked_at_iso = COALESCE(NULLIF(?, ''), carrier_checked_at_iso),
      updated_at_iso = MAX(updated_at_iso, ?)
    WHERE id = ?
  `).run(
    update.carrier ?? '',
    status,
    update.latestLocation ?? '',
    update.lastEventText ?? '',
    update.lastEventTimeIso ?? '',
    update.eventsJson ?? '',
    update.estimatedDeliveryIso ?? '',
    update.carrierCheckedAtIso ?? '',
    update.updatedAtIso ?? new Date().toISOString(),
    existing.id
  );

  const after = getRow(existing.id);
  return CARRIER_FIELDS.some((field) => existing[field] !== after?.[field]) ? 'changed' : 'unchanged';
}

/** Whether a package owns this code as its main tracking number (the update was applied). */
export function updatePackageFromCarrier(update: CarrierWebhookUpdate): boolean {
  return applyCarrierUpdate(update) !== 'unmatched';
}

/** Inserts a package known only from the 17TRACK account (cold-start rehydration). */
export function insertFromCarrier(
  update: CarrierWebhookUpdate,
  details: { merchant: string | null; itemSummary: string | null; orderId?: string | null }
): number {
  return insertRow({
    tracking_number: update.trackingNumber,
    order_id: details.orderId && isValidOrderId(details.orderId) ? details.orderId : null,
    carrier: update.carrier ?? null,
    merchant: details.merchant,
    item_summary: details.itemSummary,
    status: update.status,
    latest_location: update.latestLocation ?? null,
    last_event_text: update.lastEventText ?? null,
    last_event_time_iso: update.lastEventTimeIso ?? null,
    events_json: update.eventsJson ?? null,
    carrier_checked_at_iso: update.carrierCheckedAtIso ?? null,
    tracker_registered: 1,
    is_misc: 0,
    updated_at_iso: update.updatedAtIso ?? new Date().toISOString(),
  });
}

export function hasPackageWithTracking(trackingNumber: string): boolean {
  return findByTracking(trackingNumber) !== undefined;
}

/** The package whose main tracking number is `trackingNumber` (not an alternate), if any. */
export function getPackageByTracking(trackingNumber: string): PackageRecord | null {
  const row = findByTracking(trackingNumber);
  if (!row || row.tracking_number?.trim().toUpperCase() !== trackingNumber.trim().toUpperCase()) return null;
  return toRecord(row);
}

/** The package that lists `trackingNumber` as an earlier/alternate code, if any. */
export function getPackageByAlternateTracking(trackingNumber: string): PackageRecord | null {
  const row = findByTracking(trackingNumber);
  if (!row || row.tracking_number?.trim().toUpperCase() === trackingNumber.trim().toUpperCase()) return null;
  return toRecord(row);
}

/** Records `alternate` as an earlier code of the package whose main code is `primary`. */
export function addAlternateTracking(primary: string, alternate: string): boolean {
  const row = findByTracking(primary);
  if (!row || findByTracking(alternate)) return false;
  updateRow(row.id, { alt_tracking_numbers: formatAltTracking([...parseAltTracking(row.alt_tracking_numbers), alternate]) });
  return true;
}
