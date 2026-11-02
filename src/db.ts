import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { encryptPayload, decryptPayload } from './crypto.ts';
import type { OAuthTokens, PackageRecord, ExtractedShipment, PackageStatus, CarrierWebhookUpdate } from './types.ts';
import { STATUS_RANKS } from './types.ts';

export type { CarrierWebhookUpdate };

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

  // WAL journal mode and busy timeout for concurrent safety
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
      carrier TEXT,
      merchant TEXT,
      item_summary TEXT,
      status TEXT NOT NULL DEFAULT 'ordered',
      status_rank INTEGER NOT NULL DEFAULT 1,
      latest_location TEXT,
      ordered_at_iso TEXT,
      updated_at_iso TEXT NOT NULL DEFAULT '',
      estimated_delivery_iso TEXT,
      tracker_registered INTEGER NOT NULL DEFAULT 0,
      last_event_text TEXT
    );
  `);

  // Migrate existing tables if columns are missing from older versions
  const authCols = currentDb.prepare("PRAGMA table_info(auth_tokens)").all() as Array<{ name: string }>;
  const authColNames = new Set(authCols.map((c) => c.name));
  if (authColNames.size > 0 && !authColNames.has('encrypted_payload')) {
    currentDb.exec("ALTER TABLE auth_tokens ADD COLUMN encrypted_payload TEXT DEFAULT '';");
  }

  const pkgCols = currentDb.prepare("PRAGMA table_info(packages)").all() as Array<{ name: string }>;
  const pkgColNames = new Set(pkgCols.map((c) => c.name));
  if (pkgColNames.size > 0) {
    if (!pkgColNames.has('thread_id')) currentDb.exec("ALTER TABLE packages ADD COLUMN thread_id TEXT DEFAULT '';");
    if (!pkgColNames.has('last_gmail_message_id')) currentDb.exec("ALTER TABLE packages ADD COLUMN last_gmail_message_id TEXT DEFAULT '';");
    if (!pkgColNames.has('order_id')) currentDb.exec("ALTER TABLE packages ADD COLUMN order_id TEXT;");
    if (!pkgColNames.has('status_rank')) currentDb.exec("ALTER TABLE packages ADD COLUMN status_rank INTEGER DEFAULT 1;");
    if (!pkgColNames.has('latest_location')) currentDb.exec("ALTER TABLE packages ADD COLUMN latest_location TEXT;");
    if (!pkgColNames.has('ordered_at_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN ordered_at_iso TEXT;");
    if (!pkgColNames.has('updated_at_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN updated_at_iso TEXT DEFAULT '';");
    if (!pkgColNames.has('estimated_delivery_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN estimated_delivery_iso TEXT;");
    if (!pkgColNames.has('tracker_registered')) currentDb.exec("ALTER TABLE packages ADD COLUMN tracker_registered INTEGER NOT NULL DEFAULT 0;");
    if (!pkgColNames.has('last_event_text')) currentDb.exec("ALTER TABLE packages ADD COLUMN last_event_text TEXT;");
  }

  // Create indices after columns are guaranteed to exist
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
  if (!currentDb) {
    return initDb();
  }
  return currentDb;
}

export function closeDb(): void {
  if (currentDb) {
    currentDb.close();
    currentDb = null;
  }
}

export function isEmailProcessed(id: string): boolean {
  const db = getDb();
  const stmt = db.prepare('SELECT 1 FROM processed_emails WHERE gmail_message_id = ?');
  const row = stmt.get(id);
  return row !== undefined;
}

export function markEmailProcessed(id: string, receivedAtIso: string, isShipping: boolean): void {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO processed_emails (gmail_message_id, received_at_iso, is_shipping)
    VALUES (?, ?, ?)
    ON CONFLICT(gmail_message_id) DO UPDATE SET
      received_at_iso = excluded.received_at_iso,
      is_shipping = excluded.is_shipping
  `);
  stmt.run(id, receivedAtIso, isShipping ? 1 : 0);
}

export function getTokens(): OAuthTokens | null {
  const db = getDb();
  const stmt = db.prepare('SELECT encrypted_payload, expires_at_ms FROM auth_tokens WHERE id = 1');
  const row = stmt.get() as { encrypted_payload: string; expires_at_ms: number } | undefined;

  if (!row) {
    return null;
  }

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
  const db = getDb();
  const encryptedPayload = encryptPayload({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
  });

  const stmt = db.prepare(`
    INSERT INTO auth_tokens (id, encrypted_payload, expires_at_ms)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      encrypted_payload = excluded.encrypted_payload,
      expires_at_ms = excluded.expires_at_ms
  `);

  stmt.run(encryptedPayload, tokens.expiresAtMs);
}

export interface ReconcileInput {
  threadId: string;
  messageId: string;
  shipment: ExtractedShipment;
  receivedAtIso: string;
}

interface RawPackageRow {
  id: number;
  thread_id: string;
  last_gmail_message_id: string;
  order_id: string | null;
  tracking_number: string | null;
  carrier: string | null;
  merchant: string | null;
  item_summary: string | null;
  status: string;
  status_rank: number;
  latest_location: string | null;
  ordered_at_iso: string | null;
  updated_at_iso: string;
  estimated_delivery_iso?: string | null;
  tracker_registered?: number;
  last_event_text?: string | null;
}

function mapRowToPackage(row: RawPackageRow): PackageRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    lastGmailMessageId: row.last_gmail_message_id,
    orderId: row.order_id,
    trackingNumber: row.tracking_number,
    carrier: row.carrier,
    merchant: row.merchant,
    itemSummary: row.item_summary,
    status: row.status as PackageStatus,
    statusRank: row.status_rank,
    latestLocation: row.latest_location,
    orderedAtIso: row.ordered_at_iso,
    updatedAtIso: row.updated_at_iso,
    estimatedDeliveryIso: row.estimated_delivery_iso ?? null,
    trackerRegistered: row.tracker_registered ?? 0,
    lastEventText: row.last_event_text ?? null,
  };
}

/**
 * Reconciles an extracted shipment against existing packages using a multi-index lookup hierarchy:
 * 1. By tracking_number
 * 2. By merchant + order_id
 * 3. By thread_id
 *
 * Updates existing package without downgrading status rank, or inserts a new package.
 */
export function reconcilePackage(input: ReconcileInput): PackageRecord {
  const db = getDb();
  const { threadId, messageId, shipment, receivedAtIso } = input;

  let existing: RawPackageRow | undefined;

  // 1. Try finding by tracking number
  if (shipment.trackingNumber && shipment.trackingNumber.trim().length > 0) {
    const stmt = db.prepare('SELECT * FROM packages WHERE tracking_number = ? LIMIT 1');
    existing = stmt.get(shipment.trackingNumber.trim()) as RawPackageRow | undefined;
  }

  // 2. Try finding by merchant + order_id (case-insensitive)
  if (!existing && shipment.merchant && shipment.orderId && shipment.orderId.trim().length > 0) {
    const stmt = db.prepare('SELECT * FROM packages WHERE LOWER(merchant) = LOWER(?) AND LOWER(order_id) = LOWER(?) LIMIT 1');
    existing = stmt.get(shipment.merchant.trim(), shipment.orderId.trim()) as RawPackageRow | undefined;
  }

  // 3. Try finding by thread_id
  if (!existing && threadId && threadId.trim().length > 0) {
    const stmt = db.prepare('SELECT * FROM packages WHERE thread_id = ? LIMIT 1');
    existing = stmt.get(threadId.trim()) as RawPackageRow | undefined;
  }

  const incomingRank = STATUS_RANKS[shipment.status] ?? 1;

  if (existing) {
    // Preserve existing non-empty values when new values are missing
    const updatedTracking = (shipment.trackingNumber && shipment.trackingNumber.trim().length > 0)
      ? shipment.trackingNumber.trim()
      : existing.tracking_number;

    const updatedOrderId = (shipment.orderId && shipment.orderId.trim().length > 0)
      ? shipment.orderId.trim()
      : existing.order_id;

    const updatedCarrier = (shipment.carrier && shipment.carrier.trim().length > 0)
      ? shipment.carrier.trim()
      : existing.carrier;

    const updatedMerchant = (shipment.merchant && shipment.merchant.trim().length > 0)
      ? shipment.merchant.trim()
      : existing.merchant;

    const updatedItemSummary = (shipment.itemSummary && shipment.itemSummary.trim().length > 0)
      ? shipment.itemSummary.trim()
      : existing.item_summary;

    const updatedLocation = (shipment.latestLocation && shipment.latestLocation.trim().length > 0)
      ? shipment.latestLocation.trim()
      : existing.latest_location;

    // Only update status if incoming rank is greater or equal (prevent regression)
    const newStatus = incomingRank >= existing.status_rank ? shipment.status : existing.status;
    const newStatusRank = incomingRank >= existing.status_rank ? incomingRank : existing.status_rank;

    const orderedAtIso = existing.ordered_at_iso || (shipment.status === 'ordered' ? receivedAtIso : null);

    const updateStmt = db.prepare(`
      UPDATE packages SET
        last_gmail_message_id = ?,
        order_id = ?,
        tracking_number = ?,
        carrier = ?,
        merchant = ?,
        item_summary = ?,
        status = ?,
        status_rank = ?,
        latest_location = ?,
        ordered_at_iso = ?,
        updated_at_iso = ?
      WHERE id = ?
    `);

    updateStmt.run(
      messageId,
      updatedOrderId,
      updatedTracking,
      updatedCarrier,
      updatedMerchant,
      updatedItemSummary,
      newStatus,
      newStatusRank,
      updatedLocation,
      orderedAtIso,
      receivedAtIso,
      existing.id
    );

    const updatedRow = db.prepare('SELECT * FROM packages WHERE id = ?').get(existing.id) as unknown as RawPackageRow;
    return mapRowToPackage(updatedRow);
  }

  // Insert brand new package
  const orderedAtIso = shipment.status === 'ordered' ? receivedAtIso : null;

  const insertStmt = db.prepare(`
    INSERT INTO packages (
      thread_id,
      last_gmail_message_id,
      order_id,
      tracking_number,
      carrier,
      merchant,
      item_summary,
      status,
      status_rank,
      latest_location,
      ordered_at_iso,
      updated_at_iso
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertStmt.run(
    threadId,
    messageId,
    shipment.orderId || null,
    shipment.trackingNumber || null,
    shipment.carrier || null,
    shipment.merchant || null,
    shipment.itemSummary || null,
    shipment.status,
    incomingRank,
    shipment.latestLocation || null,
    orderedAtIso,
    receivedAtIso
  );

  const newRow = db.prepare('SELECT * FROM packages WHERE rowid = last_insert_rowid()').get() as unknown as RawPackageRow;
  return mapRowToPackage(newRow);
}

export function getAllPackages(): PackageRecord[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM packages ORDER BY updated_at_iso DESC').all() as unknown as RawPackageRow[];
  return rows.map(mapRowToPackage);
}

export function getPackageById(id: number): PackageRecord | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM packages WHERE id = ?').get(id) as unknown as RawPackageRow | undefined;
  return row ? mapRowToPackage(row) : null;
}

export function getUnregisteredPackages(): Array<{ id: number; tracking_number: string; carrier: string | null }> {
  const db = getDb();
  return db.prepare(`
    SELECT id, tracking_number, carrier
    FROM packages
    WHERE tracking_number IS NOT NULL
      AND tracking_number != ''
      AND tracker_registered = 0
      AND status != 'delivered'
  `).all() as unknown as Array<{ id: number; tracking_number: string; carrier: string | null }>;
}

export function getActiveTrackedPackages(): Array<{ id: number; tracking_number: string; carrier: string | null; status: PackageStatus }> {
  const db = getDb();
  return db.prepare(`
    SELECT id, tracking_number, carrier, status
    FROM packages
    WHERE tracking_number IS NOT NULL
      AND tracking_number != ''
      AND status != 'delivered'
  `).all() as unknown as Array<{ id: number; tracking_number: string; carrier: string | null; status: PackageStatus }>;
}

export function markPackageRegistered(trackingNumber: string): void {
  const db = getDb();
  db.prepare(`
    UPDATE packages SET tracker_registered = 1 WHERE tracking_number = ?
  `).run(trackingNumber);
}

export function updatePackageFromCarrier(update: CarrierWebhookUpdate): boolean {
  const db = getDb();
  const existing = db.prepare(`
    SELECT id, status, status_rank FROM packages WHERE tracking_number = ?
  `).get(update.trackingNumber) as { id: number; status: PackageStatus; status_rank: number } | undefined;

  if (!existing) return false;

  const incomingRank = STATUS_RANKS[update.status] ?? existing.status_rank;
  const nextRank = Math.max(existing.status_rank, incomingRank);
  const nextStatus = incomingRank >= existing.status_rank ? update.status : existing.status;
  const nowIso = update.updatedAtIso ?? new Date().toISOString();

  db.prepare(`
    UPDATE packages SET
      carrier = COALESCE(NULLIF(?, ''), carrier),
      status = ?,
      status_rank = ?,
      latest_location = COALESCE(NULLIF(?, ''), latest_location),
      last_event_text = COALESCE(NULLIF(?, ''), last_event_text),
      estimated_delivery_iso = COALESCE(NULLIF(?, ''), estimated_delivery_iso),
      updated_at_iso = MAX(updated_at_iso, ?)
    WHERE id = ?
  `).run(
    update.carrier ?? '',
    nextStatus,
    nextRank,
    update.latestLocation ?? '',
    update.lastEventText ?? '',
    update.estimatedDeliveryIso ?? '',
    nowIso,
    existing.id
  );

  return true;
}
