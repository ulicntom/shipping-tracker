import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { encryptPayload, decryptPayload } from './crypto.ts';
import type { OAuthTokens, PackageRecord, ExtractedShipment, PackageStatus, CarrierWebhookUpdate, PackageEmail, ParsedEmail } from './types.ts';
import { STATUS_RANKS } from './types.ts';
import {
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
      order_id TEXT,
      tracking_number TEXT,
      alt_tracking_numbers TEXT,
      carrier TEXT,
      merchant TEXT,
      item_summary TEXT,
      status TEXT NOT NULL DEFAULT 'ordered',
      latest_location TEXT,
      updated_at_iso TEXT NOT NULL DEFAULT '',
      is_misc INTEGER NOT NULL DEFAULT 0,
      last_event_text TEXT,
      last_event_time_iso TEXT,
      events_json TEXT,
      carrier_checked_at_iso TEXT,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      misc_pinned INTEGER NOT NULL DEFAULT 0,
      parent_id INTEGER
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_packages_tracking
      ON packages(tracking_number)
      WHERE tracking_number IS NOT NULL AND tracking_number != '';

    CREATE INDEX IF NOT EXISTS idx_packages_order_lookup
      ON packages(LOWER(merchant), LOWER(order_id))
      WHERE order_id IS NOT NULL AND order_id != '';

    CREATE INDEX IF NOT EXISTS idx_packages_thread
      ON packages(thread_id);

    CREATE TABLE IF NOT EXISTS package_emails (
      package_id INTEGER NOT NULL,
      gmail_message_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      sender TEXT NOT NULL,
      received_at_iso TEXT NOT NULL,
      PRIMARY KEY (package_id, gmail_message_id)
    );
  `);
  // Databases created before linked parcels lack the column
  if (!currentDb.prepare("SELECT 1 FROM pragma_table_info('packages') WHERE name = 'parent_id'").get()) {
    currentDb.exec('ALTER TABLE packages ADD COLUMN parent_id INTEGER');
  }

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

/** Remembers that this email fed this package, so the dashboard can link back to it. */
export function recordPackageEmail(packageId: number, email: ParsedEmail): void {
  getDb().prepare(`
    INSERT OR IGNORE INTO package_emails (package_id, gmail_message_id, thread_id, subject, sender, received_at_iso)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(packageId, email.gmailMessageId, email.threadId, email.subject, email.sender, email.receivedAtIso);
}

/** Every package's emails, newest first. */
export function getPackageEmails(): Map<number, PackageEmail[]> {
  const rows = getDb()
    .prepare('SELECT * FROM package_emails ORDER BY received_at_iso DESC')
    .all() as unknown as Array<{
      package_id: number;
      gmail_message_id: string;
      thread_id: string;
      subject: string;
      sender: string;
      received_at_iso: string;
    }>;
  const byPackage = new Map<number, PackageEmail[]>();
  for (const r of rows) {
    const list = byPackage.get(r.package_id) ?? [];
    list.push({ gmailMessageId: r.gmail_message_id, threadId: r.thread_id, subject: r.subject, sender: r.sender, receivedAtIso: r.received_at_iso });
    byPackage.set(r.package_id, list);
  }
  return byPackage;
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
  order_id: string | null;
  tracking_number: string | null;
  alt_tracking_numbers: string | null;
  carrier: string | null;
  merchant: string | null;
  item_summary: string | null;
  status: PackageStatus;
  latest_location: string | null;
  updated_at_iso: string;
  is_misc: number;
  last_event_text: string | null;
  last_event_time_iso: string | null;
  events_json: string | null;
  carrier_checked_at_iso: string | null;
  is_hidden: number;
  misc_pinned: number;
  /** Set on a linked code's row: the package it belongs to ("Same parcel as…"). */
  parent_id: number | null;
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
    orderId: row.order_id,
    trackingNumber: row.tracking_number,
    altTrackingNumbers: parseAltTracking(row.alt_tracking_numbers),
    carrier: row.carrier,
    merchant: row.merchant,
    itemSummary: row.item_summary,
    status: row.status,
    latestLocation: row.latest_location,
    updatedAtIso: row.updated_at_iso,
    isMisc: Boolean(row.is_misc),
    lastEventText: row.last_event_text,
    lastEventTimeIso: row.last_event_time_iso,
    eventsJson: row.events_json,
    carrierCheckedAtIso: row.carrier_checked_at_iso,
    isHidden: Boolean(row.is_hidden),
    miscPinned: Boolean(row.misc_pinned),
    parentId: row.parent_id ?? null,
  };
}

function getRow(id: number): PackageRow | undefined {
  return getDb().prepare('SELECT * FROM packages WHERE id = ?').get(id) as unknown as PackageRow | undefined;
}

/** The package a row belongs to: its parent when it is a linked code's row, else itself. */
function rootOf(row: PackageRow): PackageRow {
  return (row.parent_id && getRow(row.parent_id)) || row;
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
  const byThread = queryRows('SELECT * FROM packages WHERE thread_id = ? ORDER BY id', thread).find(
    (r) =>
      isMerchantCompatible(r.merchant, merchant) &&
      !(orderId && r.order_id && !sameOrderId(r.order_id, orderId))
  );
  // A linked code's row stands for its package
  return byThread && rootOf(byThread);
}

export interface ReconcileInput {
  threadId: string;
  shipment: ExtractedShipment;
  receivedAtIso: string;
}

/**
 * Applies one extracted shipment from an email to the database.
 *
 * Emails create packages, attach tracking numbers, and enrich descriptions. They never set
 * `delivered`; live status comes from 17TRACK (applyCarrierUpdate).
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
  const { threadId, shipment: extracted, receivedAtIso } = input;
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
  const touched = { updated_at_iso: receivedAtIso };

  if (tracking) {
    const known = findByTracking(tracking);
    if (known?.parent_id) {
      // A linked code: the email describes the whole package, but its codes stay with this row
      const parent = rootOf(known);
      updateRow(known.id, { ...touched, carrier: known.carrier || carrier });
      updateRow(parent.id, {
        ...touched,
        order_id: mergeOrderId(parent.order_id, orderId),
        merchant: parent.merchant || merchant,
        item_summary: longer(parent.item_summary, itemSummary),
      });
      absorbOrderSiblings(parent.id, merchant);
      adoptAlternates(known.id, tracking, shipment.altTrackingNumbers);
      return toRecord(getRow(known.id)!);
    }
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
    });
    adoptAlternates(id, tracking, shipment.altTrackingNumbers);
    return toRecord(getRow(id)!);
  }

  // No tracking number: order confirmation, pickup notice, or status note.
  if (!orderId && !merchant) {
    return {
      threadId,
      status: 'ordered',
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
  });
  return toRecord(getRow(id)!);
}

// ---------------------------------------------------------------------------
// Merging the rows of one package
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

/** The shop's name over a courier's, else the first row's merchant, else any. */
function preferredMerchant(rows: PackageRow[]): string | null {
  return rows.map((r) => r.merchant).find((m) => m && !isCourierName(m)) || rows.map((r) => r.merchant).find(Boolean) || null;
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

  const merchant = preferredMerchant(rows);

  const orderId = rows
    .map((r) => r.order_id)
    .filter((o): o is string => isValidOrderId(o))
    .sort((a, b) => b.length - a.length)[0] ?? null;

  const pick = <K extends keyof PackageRow>(key: K): PackageRow[K] | null =>
    owner[key] ?? rows.map((r) => r[key]).find((v) => v !== null && v !== undefined && v !== '') ?? null;

  for (const dup of dups) {
    moveEmails(dup.id, target.id);
    getDb().prepare('UPDATE packages SET parent_id = ? WHERE parent_id = ?').run(target.id, dup.id);
    deletePackage(dup.id);
  }
  // Merging a package with one of its own linked codes makes that code an ordinary alternate
  getDb().prepare('UPDATE packages SET parent_id = NULL WHERE parent_id = id').run();
  const merged: PackageFields = {
    tracking_number: primary,
    alt_tracking_numbers: formatAltTracking(codes.filter((c) => c !== primary)),
    order_id: orderId,
    merchant,
    carrier: pick('carrier'),
    item_summary: rows.map((r) => r.item_summary).reduce((a, b) => longer(a, b), null as string | null),
    status,
    is_misc: primary ? owner.is_misc : Math.min(...rows.map((r) => r.is_misc)),
    latest_location: pick('latest_location'),
    last_event_text: pick('last_event_text'),
    last_event_time_iso: pick('last_event_time_iso'),
    events_json: pick('events_json'),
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
    // Already part of this package (one of its linked codes, or the package this code is linked to)
    if (rootOf(other).id === rootOf(row).id) continue;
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
 * Merges rows of the same order (see sameOrderId) from compatible merchants into one package, and
 * returns how many rows were folded in. reconcilePackage applies this rule to each email; the cold
 * start (rehydrateFrom17Track) runs it over the whole table, because codes restored from 17TRACK
 * remarks arrive one row per code.
 */
export function mergeSameOrderPackages(): number {
  // The surviving row is one with a tracking code, then the one furthest along
  const survivorFirst = (a: PackageRow, b: PackageRow) => {
    if (a.tracking_number && !b.tracking_number) return -1;
    if (!a.tracking_number && b.tracking_number) return 1;
    return STATUS_RANKS[b.status] - STATUS_RANKS[a.status];
  };

  const groups: PackageRow[][] = [];
  for (const r of queryRows('SELECT * FROM packages WHERE parent_id IS NULL ORDER BY id')) {
    if (!isValidOrderId(r.order_id)) continue;
    const group = groups.find((g) => sameOrderId(g[0].order_id, r.order_id));
    if (group) group.push(r);
    else groups.push([r]);
  }

  let merged = 0;
  for (const group of groups) {
    const [target, ...rest] = group.sort(survivorFirst);
    const dups = rest.filter((dup) => isMerchantCompatible(target.merchant, dup.merchant));
    mergeRows(target, dups);
    merged += dups.length;
  }
  return merged;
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

/**
 * Active (non-Misc) packages with a tracking number, optionally including delivered ones. A linked
 * code counts as delivered once its package is.
 */
export function getTrackedPackages(options: { includeDelivered?: boolean } = {}): PackageRecord[] {
  return queryRows(`
    SELECT * FROM packages
    WHERE is_misc = 0
      AND tracking_number IS NOT NULL AND tracking_number != ''
      ${options.includeDelivered ? '' : "AND status != 'delivered'"}
      ${options.includeDelivered ? '' : "AND NOT EXISTS (SELECT 1 FROM packages p WHERE p.id = packages.parent_id AND p.status = 'delivered')"}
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
  // A linked code lives under its package, whichever table that is in
  return row && !row.parent_id ? setPackageMisc(row.id, true) : false;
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
    updated_at_iso: new Date().toISOString(),
  });
  return true;
}

/**
 * Sets a package's order ID by hand (UI "Set order #") and merges it with any other rows of that
 * order, e.g. a code restored from 17TRACK without an order after a cold start.
 */
export function setPackageOrderId(id: number, orderId: string): PackageRecord | null {
  const own = getRow(id);
  if (!isValidOrderId(orderId) || !own) return null;
  id = rootOf(own).id; // a linked code's order is its package's
  updateRow(id, { order_id: orderId.trim(), updated_at_iso: new Date().toISOString() });
  const row = getRow(id)!;
  const siblings = findByOrderId(row.order_id!).filter((r) => r.id !== id && isMerchantCompatible(r.merchant, row.merchant));
  // Merge into the oldest row so the surviving id is stable
  const [target, ...rest] = [row, ...siblings].sort((a, b) => a.id - b.id);
  mergeRows(target, rest);
  return toRecord(getRow(target.id)!);
}

/**
 * "Same parcel as…": the user says two rows are one parcel (typically a carrier handover whose
 * courier email names no order). When both have tracking codes, both keep being tracked: the row
 * owning `mainCode` (default: the more recently active one) becomes the package and drives its
 * status, and the other becomes its linked code. When only one has a code, the rows simply merge.
 * Returns the package, or null when the link is refused.
 */
export function linkSameParcel(id: number, otherId: number, mainCode?: string | null): PackageRecord | null {
  const a = getRow(id);
  const b = getRow(otherId);
  if (!a || !b || a.id === b.id || a.parent_id || b.parent_id) return null;

  if (!isValidTrackingNumber(a.tracking_number) || !isValidTrackingNumber(b.tracking_number)) {
    mergeRows(a, [b]);
    // A hand-made Manual order that just got its code is a shipment now (like "+ Track")
    updateRow(a.id, { misc_pinned: 0, updated_at_iso: new Date().toISOString() });
    return toRecord(getRow(a.id)!);
  }

  const main = mainCode?.trim().toUpperCase();
  const owner = main ? [a, b].find((r) => r.tracking_number!.trim().toUpperCase() === main) : undefined;
  if (main && !owner) return null;
  const parent = owner ?? [a, b].sort(compareActivity)[1];
  const child = parent === a ? b : a;

  updateRow(parent.id, {
    order_id: mergeOrderId(parent.order_id, isValidOrderId(child.order_id) ? child.order_id : null),
    merchant: preferredMerchant([parent, child]),
    item_summary: longer(parent.item_summary, child.item_summary),
    updated_at_iso: new Date().toISOString(),
  });
  // Without an order ID the linked row can't match emails by order, or be merged by it
  updateRow(child.id, { parent_id: parent.id, order_id: null, is_misc: 0, misc_pinned: 0, is_hidden: 0 });
  getDb().prepare('UPDATE packages SET parent_id = ? WHERE parent_id = ?').run(parent.id, child.id);
  return toRecord(getRow(parent.id)!);
}

/** Undoes "Same parcel as…": the linked code's row becomes a package of its own again. */
export function unlinkParcel(id: number): boolean {
  return getDb().prepare('UPDATE packages SET parent_id = NULL WHERE id = ? AND parent_id IS NOT NULL').run(id).changes > 0;
}

export function deletePackage(id: number): boolean {
  getDb().prepare('DELETE FROM package_emails WHERE package_id = ?').run(id);
  getDb().prepare('UPDATE packages SET parent_id = NULL WHERE parent_id = ?').run(id); // its linked codes stand alone again
  return getDb().prepare('DELETE FROM packages WHERE id = ?').run(id).changes > 0;
}

/** Hands a package's email records to another package (the one it was merged into). */
function moveEmails(fromId: number, toId: number): void {
  getDb().prepare('UPDATE OR IGNORE package_emails SET package_id = ? WHERE package_id = ?').run(toId, fromId);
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
    update.carrierCheckedAtIso ?? '',
    update.updatedAtIso ?? new Date().toISOString(),
    existing.id
  );

  const after = getRow(existing.id);
  return CARRIER_FIELDS.some((field) => existing[field] !== after?.[field]) ? 'changed' : 'unchanged';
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
