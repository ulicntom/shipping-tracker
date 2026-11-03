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
      events_json TEXT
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
  const { threadId, messageId, shipment, receivedAtIso } = input;
  const tracking = isValidTrackingNumber(shipment.trackingNumber) ? shipment.trackingNumber!.trim() : null;
  const orderId = isValidOrderId(shipment.orderId) ? shipment.orderId!.trim() : null;
  const merchant = trimOrNull(shipment.merchant);
  const carrier = trimOrNull(shipment.carrier);
  const itemSummary = trimOrNull(shipment.itemSummary);
  const touched = { last_gmail_message_id: messageId, updated_at_iso: receivedAtIso };

  if (tracking) {
    const known = findByTracking(tracking);
    if (known) {
      let summary = known.item_summary;
      let orderedAt = known.ordered_at_iso;
      if (orderId && merchant) {
        const untrackedTwin = findByOrderId(orderId).find(
          (r) =>
            r.id !== known.id &&
            (r.is_misc === 1 || !r.tracking_number) &&
            isMerchantCompatible(r.merchant, merchant)
        );
        if (untrackedTwin) {
          summary = longer(summary, untrackedTwin.item_summary);
          orderedAt = orderedAt || untrackedTwin.ordered_at_iso;
          deletePackage(untrackedTwin.id);
        }
      }
      updateRow(known.id, {
        ...touched,
        order_id: mergeOrderId(known.order_id, orderId),
        merchant: known.merchant || merchant,
        carrier: known.carrier || carrier,
        item_summary: longer(summary, itemSummary),
        ordered_at_iso: orderedAt,
      });
      return toRecord(getRow(known.id)!);
    }

    const match = findMatch(threadId, orderId, merchant);
    if (match) {
      const alts = new Set(parseAltTracking(match.alt_tracking_numbers));
      if (match.tracking_number && match.tracking_number !== tracking) alts.add(match.tracking_number);
      const promote = match.is_misc === 1 || !isValidTrackingNumber(match.tracking_number);
      updateRow(match.id, {
        ...touched,
        tracking_number: tracking,
        alt_tracking_numbers: formatAltTracking([...alts]),
        order_id: mergeOrderId(match.order_id, orderId),
        merchant: match.merchant || merchant,
        carrier: carrier || match.carrier,
        item_summary: match.item_summary || itemSummary,
        tracker_registered: 0,
        ...(promote ? { is_misc: 0, status: 'shipped' as const } : {}),
      });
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

function mergeTwoRows(target: PackageRow, dup: PackageRow): void {
  const tracks = [
    target.tracking_number,
    dup.tracking_number,
    ...parseAltTracking(target.alt_tracking_numbers),
    ...parseAltTracking(dup.alt_tracking_numbers),
  ]
    .filter((t): t is string => isValidTrackingNumber(t))
    .map((t) => t.trim());
  const primaryTracking = tracks[0] ?? null;
  const altTracking = formatAltTracking(tracks.filter((t) => t !== primaryTracking));

  const status = STATUS_RANKS[dup.status] > STATUS_RANKS[target.status] ? dup.status : target.status;

  let merchant = target.merchant || dup.merchant;
  if (isCourierName(merchant)) {
    const other = dup.merchant || target.merchant;
    if (other && !isCourierName(other)) merchant = other;
  }

  const orderIds = [target.order_id, dup.order_id].filter((o): o is string => isValidOrderId(o));
  const orderId = orderIds.sort((a, b) => b.length - a.length)[0] ?? null;

  deletePackage(dup.id);
  const merged: PackageFields = {
    tracking_number: primaryTracking,
    alt_tracking_numbers: altTracking,
    order_id: orderId,
    carrier: target.carrier || dup.carrier,
    merchant,
    item_summary: longer(target.item_summary, dup.item_summary),
    status,
    latest_location: target.latest_location || dup.latest_location,
    last_event_text: target.last_event_text || dup.last_event_text,
    last_event_time_iso: target.last_event_time_iso || dup.last_event_time_iso,
    events_json: target.events_json || dup.events_json,
  };
  updateRow(target.id, merged);
  Object.assign(target, merged);
}

/**
 * Scans the whole table and merges rows that are the same package: same tracking number, or the same
 * order (see sameOrderId) from compatible merchants without conflicting tracking numbers.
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
    const [target, ...dups] = group.sort(preferring('order_id'));
    for (const dup of dups) {
      if (!isMerchantCompatible(target.merchant, dup.merchant)) continue;
      if (target.order_id && dup.order_id && !sameOrderId(target.order_id, dup.order_id)) continue;
      mergeTwoRows(target, dup);
      mergedCount++;
    }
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
    const [target, ...dups] = group.sort(preferring('tracking_number'));
    for (const dup of dups) {
      if (!isMerchantCompatible(target.merchant, dup.merchant)) continue;
      // Two different live tracking numbers = two parcels of one order: keep both
      const tTrack = target.tracking_number?.trim().toUpperCase();
      const dTrack = dup.tracking_number?.trim().toUpperCase();
      if (tTrack && dTrack && tTrack !== dTrack) {
        const tAlts = parseAltTracking(target.alt_tracking_numbers).map((t) => t.toUpperCase());
        const dAlts = parseAltTracking(dup.alt_tracking_numbers).map((t) => t.toUpperCase());
        if (!tAlts.includes(dTrack) && !dAlts.includes(tTrack)) continue;
      }
      mergeTwoRows(target, dup);
      mergedCount++;
    }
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

export function setPackageMisc(id: number, isMisc: boolean): boolean {
  return (
    getDb()
      .prepare('UPDATE packages SET is_misc = ?, updated_at_iso = ? WHERE id = ?')
      .run(isMisc ? 1 : 0, new Date().toISOString(), id).changes > 0
  );
}

/** Moves the package with this tracking number to Misc (e.g. 17TRACK cannot track it). */
export function markMiscByTracking(trackingNumber: string): boolean {
  const row = findByTracking(trackingNumber);
  return row ? setPackageMisc(row.id, true) : false;
}

/** Assigns a tracking number by hand (UI "+ Track"), promoting a Misc order to Active. */
export function setPackageTrackingNumber(id: number, trackingNumber: string): boolean {
  if (!isValidTrackingNumber(trackingNumber)) return false;
  const clean = trackingNumber.trim();
  const owner = findByTracking(clean);
  if (owner && owner.id !== id) return false;
  return (
    getDb()
      .prepare(`
        UPDATE packages SET
          tracking_number = ?, is_misc = 0, status = 'shipped', tracker_registered = 0, updated_at_iso = ?
        WHERE id = ?
      `)
      .run(clean, new Date().toISOString(), id).changes > 0
  );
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

/**
 * Applies a live carrier update. 17TRACK is authoritative for status, except that a delivered
 * package is never moved back to an in-transit status (only the user can revert it).
 */
export function updatePackageFromCarrier(update: CarrierWebhookUpdate): boolean {
  const existing = findByTracking(update.trackingNumber);
  if (!existing) return false;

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
    update.updatedAtIso ?? new Date().toISOString(),
    existing.id
  );
  return true;
}

/** Inserts a package known only from the 17TRACK account (cold-start rehydration). */
export function insertFromCarrier(
  update: CarrierWebhookUpdate,
  details: { merchant: string | null; itemSummary: string | null }
): number {
  return insertRow({
    tracking_number: update.trackingNumber,
    carrier: update.carrier ?? null,
    merchant: details.merchant,
    item_summary: details.itemSummary,
    status: update.status,
    latest_location: update.latestLocation ?? null,
    last_event_text: update.lastEventText ?? null,
    last_event_time_iso: update.lastEventTimeIso ?? null,
    events_json: update.eventsJson ?? null,
    tracker_registered: 1,
    is_misc: 0,
    updated_at_iso: update.updatedAtIso ?? new Date().toISOString(),
  });
}

export function hasPackageWithTracking(trackingNumber: string): boolean {
  return findByTracking(trackingNumber) !== undefined;
}
