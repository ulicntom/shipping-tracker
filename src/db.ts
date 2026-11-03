import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { encryptPayload, decryptPayload } from './crypto.ts';
import type { OAuthTokens, PackageRecord, ExtractedShipment, PackageStatus, CarrierWebhookUpdate } from './types.ts';
import { STATUS_RANKS } from './types.ts';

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
      alt_tracking_numbers TEXT,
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
      last_event_text TEXT,
      last_event_time_iso TEXT,
      events_json TEXT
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
    if (!pkgColNames.has('alt_tracking_numbers')) currentDb.exec("ALTER TABLE packages ADD COLUMN alt_tracking_numbers TEXT;");
    if (!pkgColNames.has('status_rank')) currentDb.exec("ALTER TABLE packages ADD COLUMN status_rank INTEGER DEFAULT 1;");
    if (!pkgColNames.has('latest_location')) currentDb.exec("ALTER TABLE packages ADD COLUMN latest_location TEXT;");
    if (!pkgColNames.has('ordered_at_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN ordered_at_iso TEXT;");
    if (!pkgColNames.has('updated_at_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN updated_at_iso TEXT DEFAULT '';");
    if (!pkgColNames.has('estimated_delivery_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN estimated_delivery_iso TEXT;");
    if (!pkgColNames.has('tracker_registered')) currentDb.exec("ALTER TABLE packages ADD COLUMN tracker_registered INTEGER NOT NULL DEFAULT 0;");
    if (!pkgColNames.has('last_event_text')) currentDb.exec("ALTER TABLE packages ADD COLUMN last_event_text TEXT;");
    if (!pkgColNames.has('last_event_time_iso')) currentDb.exec("ALTER TABLE packages ADD COLUMN last_event_time_iso TEXT;");
    if (!pkgColNames.has('events_json')) currentDb.exec("ALTER TABLE packages ADD COLUMN events_json TEXT;");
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
  alt_tracking_numbers?: string | null;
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
  last_event_time_iso?: string | null;
  events_json?: string | null;
}

const INVALID_TRACKING_SET = new Set([
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'unknown',
  'no',
  'tbd',
  'pending',
  '-',
  '--',
  'false',
  'true',
  'number',
  'details',
  'order',
  'tracking',
  'package',
  'shipment',
  'item',
  'items',
  'delivery',
  'standard',
  'express',
  'courier',
]);

export function isValidTrackingNumber(track?: string | null): boolean {
  if (!track || typeof track !== 'string') return false;
  const clean = track.trim();
  if (clean.length < 5 || clean.length > 40) return false;
  if (INVALID_TRACKING_SET.has(clean.toLowerCase())) return false;
  // Must contain at least one digit
  if (!/[0-9]/.test(clean)) return false;
  // Disallow phrases with multiple words / spaces
  if (clean.split(/\s+/).length > 2) return false;
  return true;
}

const INVALID_ORDER_SET = new Set([
  'number',
  'details',
  'summary',
  'confirmation',
  'status',
  'update',
  'shipped',
  'delivered',
  'package',
  'shipment',
  'information',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'unknown',
  '-',
  '--',
  'false',
  'true',
]);

export function isValidOrderId(orderId?: string | null): boolean {
  if (!orderId || typeof orderId !== 'string') return false;
  const clean = orderId.trim();
  if (clean.length < 5 || clean.length > 50) return false;
  if (INVALID_ORDER_SET.has(clean.toLowerCase())) return false;
  if (!/[0-9a-zA-Z]/.test(clean)) return false;
  if (clean.split(/\s+/).length > 2) return false;
  return true;
}

export function parseAltTracking(val?: string | null): string[] {
  if (!val) return [];
  try {
    const parsed = JSON.parse(val);
    if (Array.isArray(parsed)) {
      return Array.from(new Set(parsed.map(String).map((s) => s.trim()).filter((s) => isValidTrackingNumber(s))));
    }
  } catch {}
  return Array.from(new Set(val.split(',').map((s) => s.trim()).filter((s) => isValidTrackingNumber(s))));
}

export function formatAltTracking(list: string[]): string | null {
  const unique = Array.from(new Set(list.map((s) => s.trim()).filter((s) => isValidTrackingNumber(s))));
  return unique.length > 0 ? JSON.stringify(unique) : null;
}

const KNOWN_RETAILERS: Record<string, string> = {
  aliexpress: 'aliexpress',
  alza: 'alza',
  'alza.cz': 'alza',
  uniqlo: 'uniqlo',
  mchose: 'mchose',
  amazon: 'amazon',
  ebay: 'ebay',
  apple: 'apple',
  czc: 'czc',
  'czc.cz': 'czc',
  bestbuy: 'bestbuy',
  'best buy': 'bestbuy',
  walmart: 'walmart',
  target: 'target',
  ikea: 'ikea',
  zalando: 'zalando',
  'gts alive': 'gts alive',
  isic: 'gts alive',
  temu: 'temu',
  shein: 'shein',
  allegro: 'allegro',
};

function normalizeMerchantFamily(m?: string | null): string | null {
  if (!m) return null;
  const s = m.trim().toLowerCase().replace(/[\._-]/g, ' ');
  for (const [key, family] of Object.entries(KNOWN_RETAILERS)) {
    if (s === key || s.includes(key)) {
      return family;
    }
  }
  return s;
}

export function isMerchantCompatible(m1?: string | null, m2?: string | null): boolean {
  if (!m1 || !m2) return true;
  const f1 = normalizeMerchantFamily(m1);
  const f2 = normalizeMerchantFamily(m2);
  if (!f1 || !f2) return true;
  if (f1 === f2) return true;

  // If both are known distinct retail store families: definitely INCOMPATIBLE!
  const knownFamilies = new Set(Object.values(KNOWN_RETAILERS));
  if (knownFamilies.has(f1) && knownFamilies.has(f2) && f1 !== f2) {
    return false;
  }

  // Couriers are carriers, not retail stores
  const couriers = [
    'česká pošta',
    'ceska posta',
    'czech post',
    'balíkovna',
    'balikovna',
    'dhl',
    'gls',
    'ppl',
    'dpd',
    'ups',
    'usps',
    'fedex',
    'yunexpress',
    'cainiao',
    'postnl',
    'packeta',
    'zasilkovna',
    'zásilkovna',
    'carrier',
    'postal',
  ];
  const isCourier1 = couriers.some((c) => f1.includes(c));
  const isCourier2 = couriers.some((c) => f2.includes(c));

  // If one is a known retailer and the other is a known courier:
  // They are distinct entities and should NOT match by merchant!
  if ((knownFamilies.has(f1) && isCourier2) || (knownFamilies.has(f2) && isCourier1)) {
    return false;
  }

  // If one string contains the other and length >= 4:
  if (f1.length >= 4 && f2.length >= 4 && (f1.includes(f2) || f2.includes(f1))) {
    return true;
  }

  return false;
}

function mapRowToPackage(row: RawPackageRow): PackageRecord {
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
    status: row.status as PackageStatus,
    statusRank: row.status_rank,
    latestLocation: row.latest_location,
    orderedAtIso: row.ordered_at_iso,
    updatedAtIso: row.updated_at_iso,
    estimatedDeliveryIso: row.estimated_delivery_iso ?? null,
    trackerRegistered: row.tracker_registered ?? 0,
    lastEventText: row.last_event_text ?? null,
    lastEventTimeIso: row.last_event_time_iso ?? null,
    eventsJson: row.events_json ?? null,
    last_event_text: row.last_event_text ?? null,
    last_event_time_iso: row.last_event_time_iso ?? null,
    events_json: row.events_json ?? null,
  };
}

/**
 * Reconciles an extracted shipment against existing packages using a multi-index lookup hierarchy:
 * 1. By tracking_number (primary or alt_tracking_numbers)
 * 2. By merchant + order_id
 * 3. By thread_id
 *
 * If an update connects two previously separate records (e.g. order confirmation & courier handover),
 * it safely merges them into a single coherent package without status regression.
 */
export function reconcilePackage(input: ReconcileInput): PackageRecord {
  const db = getDb();
  const { threadId, messageId, shipment, receivedAtIso } = input;

  const validTracking = isValidTrackingNumber(shipment.trackingNumber)
    ? shipment.trackingNumber!.trim()
    : null;
  const validOrderId = isValidOrderId(shipment.orderId)
    ? shipment.orderId!.trim()
    : null;

  let matchByTracking: RawPackageRow | undefined;
  let matchByOrder: RawPackageRow | undefined;
  let matchByThread: RawPackageRow | undefined;

  // 1. Try finding by tracking number (primary or in alt_tracking_numbers)
  if (validTracking) {
    matchByTracking = db
      .prepare(`
        SELECT * FROM packages 
        WHERE tracking_number = ? 
           OR (alt_tracking_numbers IS NOT NULL AND (
             alt_tracking_numbers = ?
             OR alt_tracking_numbers LIKE '%"' || ? || '"%'
           ))
        LIMIT 1
      `)
      .get(validTracking, validTracking, validTracking) as RawPackageRow | undefined;
  }

  // 2. Try finding by merchant + order_id (case-insensitive)
  if (validOrderId) {
    const candidates = db
      .prepare(`SELECT * FROM packages WHERE LOWER(order_id) = LOWER(?)`)
      .all(validOrderId) as unknown as RawPackageRow[];

    matchByOrder = candidates.find((c) => isMerchantCompatible(c.merchant, shipment.merchant));

    // Prefix match fallback if an older record had a truncated order ID (length >= 15)
    if (!matchByOrder && validOrderId.length >= 15) {
      const prefixCandidates = db
        .prepare(`
          SELECT * FROM packages 
          WHERE order_id IS NOT NULL 
            AND (order_id LIKE ? || '%' OR ? LIKE order_id || '%')
            AND LENGTH(order_id) >= 15
        `)
        .all(validOrderId, validOrderId) as unknown as RawPackageRow[];
      matchByOrder = prefixCandidates.find((c) => isMerchantCompatible(c.merchant, shipment.merchant));
    }
  }

  // 3. Try finding by thread_id
  if (threadId && threadId.trim().length > 0) {
    const threadCandidates = db
      .prepare('SELECT * FROM packages WHERE thread_id = ?')
      .all(threadId.trim()) as unknown as RawPackageRow[];
    for (const cand of threadCandidates) {
      if (!isMerchantCompatible(cand.merchant, shipment.merchant)) continue;
      const candOrderId = cand.order_id?.trim().toLowerCase();
      const inOrderId = validOrderId?.toLowerCase();
      if (candOrderId && inOrderId && candOrderId !== inOrderId) continue;
      const candTrack = isValidTrackingNumber(cand.tracking_number) ? cand.tracking_number!.trim().toUpperCase() : null;
      const inTrack = validTracking ? validTracking.toUpperCase() : null;
      if (candTrack && inTrack && candTrack !== inTrack) {
        const candAlts = parseAltTracking(cand.alt_tracking_numbers).map((t) => t.toUpperCase());
        if (!candAlts.includes(inTrack)) continue;
      }
      matchByThread = cand;
      break;
    }
  }

  const incomingRank = STATUS_RANKS[shipment.status] ?? 1;

  // CASE A: Dual Match across different records -> MERGE THEM IF COMPATIBLE!
  if (matchByTracking && matchByOrder && matchByTracking.id !== matchByOrder.id) {
    const target = matchByTracking;
    const duplicate = matchByOrder;

    const merchantsCompatible =
      isMerchantCompatible(target.merchant, duplicate.merchant) &&
      isMerchantCompatible(target.merchant, shipment.merchant) &&
      isMerchantCompatible(duplicate.merchant, shipment.merchant);

    const ordersCompatible =
      !target.order_id ||
      !duplicate.order_id ||
      target.order_id.toLowerCase() === duplicate.order_id.toLowerCase() ||
      (Math.min(target.order_id.length, duplicate.order_id.length) >= 15 &&
        (target.order_id.toLowerCase().startsWith(duplicate.order_id.toLowerCase()) ||
          duplicate.order_id.toLowerCase().startsWith(target.order_id.toLowerCase())));

    const targetTrack = isValidTrackingNumber(target.tracking_number) ? target.tracking_number!.trim().toUpperCase() : null;
    const dupTrack = isValidTrackingNumber(duplicate.tracking_number) ? duplicate.tracking_number!.trim().toUpperCase() : null;
    const trackingCompatible =
      !targetTrack ||
      !dupTrack ||
      targetTrack === dupTrack ||
      parseAltTracking(target.alt_tracking_numbers).map((t) => t.toUpperCase()).includes(dupTrack) ||
      parseAltTracking(duplicate.alt_tracking_numbers).map((t) => t.toUpperCase()).includes(targetTrack);

    if (merchantsCompatible && ordersCompatible && trackingCompatible) {
      // Safe to merge
      const allTracks = new Set<string>([
        ...parseAltTracking(target.alt_tracking_numbers),
        ...parseAltTracking(duplicate.alt_tracking_numbers),
      ]);
      if (isValidTrackingNumber(target.tracking_number)) allTracks.add(target.tracking_number!.trim());
      if (isValidTrackingNumber(duplicate.tracking_number)) allTracks.add(duplicate.tracking_number!.trim());
      if (validTracking) allTracks.add(validTracking);

      const trackCandidates = [
        validTracking,
        target.tracking_number,
        duplicate.tracking_number,
      ].filter((t): t is string => isValidTrackingNumber(t));
      const primaryTracking = trackCandidates[0] || Array.from(allTracks)[0] || null;
      if (primaryTracking) allTracks.delete(primaryTracking);
      const altTrackingJson = formatAltTracking(Array.from(allTracks));

      // Combine metadata
      let orderId = validOrderId || target.order_id || duplicate.order_id;
      if (!isValidOrderId(orderId)) orderId = null;

      const carrier = shipment.carrier?.trim() || target.carrier || duplicate.carrier;

      // Prefer clean retailer merchant over courier name
      const couriers = [
        'česká pošta',
        'ceska posta',
        'czech post',
        'balíkovna',
        'balikovna',
        'dhl',
        'gls',
        'ppl',
        'dpd',
        'ups',
        'usps',
        'fedex',
        'yunexpress',
        'cainiao',
        'postnl',
        'carrier',
        'postal',
      ];
      let merchant = target.merchant || duplicate.merchant || shipment.merchant?.trim();
      if (merchant && couriers.some((c) => merchant!.toLowerCase().includes(c))) {
        const otherMerchant = duplicate.merchant || shipment.merchant?.trim() || target.merchant;
        if (otherMerchant && !couriers.some((c) => otherMerchant.toLowerCase().includes(c))) {
          merchant = otherMerchant;
        }
      }

      // Longest item summary
      const summaries = [target.item_summary, duplicate.item_summary, shipment.itemSummary?.trim()].filter(Boolean) as string[];
      summaries.sort((a, b) => b.length - a.length);
      const itemSummary = summaries[0] || null;

      const maxRank = Math.max(target.status_rank, duplicate.status_rank, incomingRank);
      const finalStatus =
        maxRank === target.status_rank
          ? target.status
          : maxRank === duplicate.status_rank
            ? duplicate.status
            : shipment.status;

      const location = shipment.latestLocation?.trim() || target.latest_location || duplicate.latest_location;
      const lastEvent = shipment.lastEventText?.trim() || target.last_event_text || duplicate.last_event_text;
      const orderedAtIso = target.ordered_at_iso || duplicate.ordered_at_iso || (shipment.status === 'ordered' ? receivedAtIso : null);

      // Delete duplicate record
      db.prepare('DELETE FROM packages WHERE id = ?').run(duplicate.id);

      // Update target record
      db.prepare(`
        UPDATE packages SET
          last_gmail_message_id = ?,
          order_id = ?,
          tracking_number = ?,
          alt_tracking_numbers = ?,
          carrier = ?,
          merchant = ?,
          item_summary = ?,
          status = ?,
          status_rank = ?,
          latest_location = ?,
          last_event_text = ?,
          ordered_at_iso = ?,
          updated_at_iso = ?
        WHERE id = ?
      `).run(
        messageId,
        orderId || null,
        primaryTracking || null,
        altTrackingJson || null,
        carrier || null,
        merchant || null,
        itemSummary || null,
        finalStatus,
        maxRank,
        location || null,
        lastEvent || null,
        orderedAtIso || null,
        receivedAtIso,
        target.id
      );

      const updatedRow = db.prepare('SELECT * FROM packages WHERE id = ?').get(target.id) as unknown as RawPackageRow;
      return mapRowToPackage(updatedRow);
    }
  }

  // CASE B: Single Match (by tracking, order, or thread)
  const existing =
    (matchByTracking && isMerchantCompatible(matchByTracking.merchant, shipment.merchant) ? matchByTracking : undefined) ||
    (matchByOrder && isMerchantCompatible(matchByOrder.merchant, shipment.merchant) ? matchByOrder : undefined) ||
    matchByTracking ||
    matchByOrder ||
    matchByThread;

  if (existing) {
    // Check for carrier handover (tracking number assignment or change)
    let updatedTracking = isValidTrackingNumber(existing.tracking_number) ? existing.tracking_number : null;
    const altTracks = new Set<string>(parseAltTracking(existing.alt_tracking_numbers));

    if (validTracking) {
      if (updatedTracking && updatedTracking !== validTracking) {
        altTracks.add(updatedTracking);
        updatedTracking = validTracking;
      } else if (!updatedTracking) {
        updatedTracking = validTracking;
      }
    }
    const altTrackingJson = formatAltTracking(Array.from(altTracks));

    let updatedOrderId = validOrderId || existing.order_id;
    if (!isValidOrderId(updatedOrderId)) updatedOrderId = null;

    const updatedCarrier = shipment.carrier && shipment.carrier.trim().length > 0
      ? shipment.carrier.trim()
      : existing.carrier;

    const updatedMerchant = shipment.merchant && shipment.merchant.trim().length > 0
      ? shipment.merchant.trim()
      : existing.merchant;

    const updatedItemSummary = shipment.itemSummary && shipment.itemSummary.trim().length > 0
      ? shipment.itemSummary.trim()
      : existing.item_summary;

    const updatedLocation = shipment.latestLocation && shipment.latestLocation.trim().length > 0
      ? shipment.latestLocation.trim()
      : existing.latest_location;

    // Only update status if incoming rank is greater or equal (prevent regression)
    const newStatus = incomingRank >= existing.status_rank ? shipment.status : existing.status;
    const newStatusRank = incomingRank >= existing.status_rank ? incomingRank : existing.status_rank;

    const orderedAtIso = existing.ordered_at_iso || (shipment.status === 'ordered' ? receivedAtIso : null);

    db.prepare(`
      UPDATE packages SET
        last_gmail_message_id = ?,
        order_id = ?,
        tracking_number = ?,
        alt_tracking_numbers = ?,
        carrier = ?,
        merchant = ?,
        item_summary = ?,
        status = ?,
        status_rank = ?,
        latest_location = ?,
        last_event_text = COALESCE(NULLIF(?, ''), last_event_text),
        ordered_at_iso = ?,
        updated_at_iso = ?
      WHERE id = ?
    `).run(
      messageId,
      updatedOrderId || null,
      updatedTracking || null,
      altTrackingJson || null,
      updatedCarrier || null,
      updatedMerchant || null,
      updatedItemSummary || null,
      newStatus,
      newStatusRank,
      updatedLocation || null,
      shipment.lastEventText ?? '',
      orderedAtIso || null,
      receivedAtIso,
      existing.id
    );

    const updatedRow = db.prepare('SELECT * FROM packages WHERE id = ?').get(existing.id) as unknown as RawPackageRow;
    return mapRowToPackage(updatedRow);
  }

  // CASE C: Insert brand new package
  // Guard against phantom packages with no valid tracking number, no valid order ID, and no merchant
  if (!validTracking && !validOrderId && !shipment.merchant?.trim()) {
    return {
      threadId,
      lastGmailMessageId: messageId,
      status: 'ordered',
      statusRank: 1,
      updatedAtIso: receivedAtIso,
    };
  }

  const orderedAtIso = shipment.status === 'ordered' ? receivedAtIso : null;

  db.prepare(`
    INSERT INTO packages (
      thread_id,
      last_gmail_message_id,
      order_id,
      tracking_number,
      alt_tracking_numbers,
      carrier,
      merchant,
      item_summary,
      status,
      status_rank,
      latest_location,
      last_event_text,
      ordered_at_iso,
      updated_at_iso
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    threadId,
    messageId,
    validOrderId || null,
    validTracking || null,
    null,
    shipment.carrier || null,
    shipment.merchant || null,
    shipment.itemSummary || null,
    shipment.status,
    incomingRank,
    shipment.latestLocation || null,
    shipment.lastEventText || null,
    orderedAtIso,
    receivedAtIso
  );

  const newRow = db.prepare('SELECT * FROM packages WHERE rowid = last_insert_rowid()').get() as unknown as RawPackageRow;
  return mapRowToPackage(newRow);
}

function mergeTwoRows(target: RawPackageRow, dup: RawPackageRow): void {
  const db = getDb();
  const allTracks = new Set<string>([
    ...parseAltTracking(target.alt_tracking_numbers),
    ...parseAltTracking(dup.alt_tracking_numbers),
  ]);
  if (isValidTrackingNumber(target.tracking_number)) allTracks.add(target.tracking_number!.trim());
  if (isValidTrackingNumber(dup.tracking_number)) allTracks.add(dup.tracking_number!.trim());

  const primaryTracking =
    (isValidTrackingNumber(target.tracking_number) ? target.tracking_number!.trim() : null) ||
    (isValidTrackingNumber(dup.tracking_number) ? dup.tracking_number!.trim() : null) ||
    Array.from(allTracks)[0] ||
    null;
  if (primaryTracking) allTracks.delete(primaryTracking);
  const altTrackingJson = formatAltTracking(Array.from(allTracks));

  const summaries = [target.item_summary, dup.item_summary].filter(Boolean) as string[];
  summaries.sort((a, b) => b.length - a.length);
  const itemSummary = summaries[0] || null;

  const maxRank = Math.max(target.status_rank, dup.status_rank);
  const finalStatus = maxRank === target.status_rank ? target.status : dup.status;
  const carrier = target.carrier || dup.carrier;
  const couriers = [
    'česká pošta',
    'ceska posta',
    'czech post',
    'balíkovna',
    'balikovna',
    'dhl',
    'gls',
    'ppl',
    'dpd',
    'ups',
    'usps',
    'fedex',
    'yunexpress',
    'cainiao',
    'postnl',
    'carrier',
    'postal',
  ];
  let merchant = target.merchant || dup.merchant;
  if (merchant && couriers.some((c) => merchant!.toLowerCase().includes(c))) {
    const other = dup.merchant || target.merchant;
    if (other && !couriers.some((c) => other.toLowerCase().includes(c))) {
      merchant = other;
    }
  }

  let orderId = target.order_id;
  if (!isValidOrderId(orderId) || (dup.order_id && isValidOrderId(dup.order_id) && dup.order_id.length > (orderId?.length || 0))) {
    orderId = dup.order_id;
  }
  if (!isValidOrderId(orderId)) {
    orderId = null;
  }

  const location = target.latest_location || dup.latest_location;
  const lastEvent = target.last_event_text || dup.last_event_text;
  const lastEventTimeIso = target.last_event_time_iso || dup.last_event_time_iso;
  const eventsJson = target.events_json || dup.events_json;

  db.prepare('DELETE FROM packages WHERE id = ?').run(dup.id);
  db.prepare(`
    UPDATE packages SET
      tracking_number = ?,
      alt_tracking_numbers = ?,
      order_id = ?,
      carrier = ?,
      merchant = ?,
      item_summary = ?,
      status = ?,
      status_rank = ?,
      latest_location = ?,
      last_event_text = ?,
      last_event_time_iso = ?,
      events_json = ?
    WHERE id = ?
  `).run(
    primaryTracking || null,
    altTrackingJson || null,
    orderId || null,
    carrier || null,
    merchant || null,
    itemSummary || null,
    finalStatus,
    maxRank,
    location || null,
    lastEvent || null,
    lastEventTimeIso || null,
    eventsJson || null,
    target.id
  );

  // Keep in-memory target row up-to-date for subsequent merge iterations
  target.tracking_number = primaryTracking || null;
  target.alt_tracking_numbers = altTrackingJson || null;
  target.order_id = orderId || null;
  target.carrier = carrier || null;
  target.merchant = merchant || null;
  target.item_summary = itemSummary || null;
  target.status = finalStatus;
  target.status_rank = maxRank;
  target.latest_location = location || null;
  target.last_event_text = lastEvent || null;
  target.last_event_time_iso = lastEventTimeIso || null;
  target.events_json = eventsJson || null;
}

/**
 * Retroactively scans and combines duplicate packages in the SQLite database
 * caused by carrier handovers, split order/shipping threads, or historical imports.
 */
export function deduplicateExistingPackages(): { merged: number } {
  const db = getDb();
  let mergedCount = 0;

  // Clean up invalid phantom order IDs
  db.prepare(`
    UPDATE packages 
    SET order_id = NULL 
    WHERE LOWER(order_id) IN ('number', 'details', 'summary', 'confirmation', 'status', 'update', 'package', 'shipment', 'information', 'n/a', 'na', 'none', 'null', 'undefined', 'unknown', '-')
  `).run();

  // Clean up invalid phantom tracking numbers
  db.prepare(`
    UPDATE packages 
    SET tracking_number = NULL 
    WHERE LOWER(tracking_number) IN ('n/a', 'na', 'none', 'null', 'undefined', 'unknown', 'no', 'tbd', 'pending', '-', '--', 'false', 'true', 'number', 'details', 'order', 'tracking', 'package', 'shipment')
  `).run();

  // 1. Deduplicate by tracking_number (any packages sharing the exact same tracking code)
  const rows1 = db.prepare('SELECT * FROM packages ORDER BY id ASC').all() as unknown as RawPackageRow[];
  const byTracking = new Map<string, RawPackageRow[]>();
  for (const r of rows1) {
    if (isValidTrackingNumber(r.tracking_number)) {
      const key = r.tracking_number!.trim().toUpperCase();
      if (!byTracking.has(key)) byTracking.set(key, []);
      byTracking.get(key)!.push(r);
    }
  }

  for (const [, group] of byTracking.entries()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => {
      if (a.order_id && !b.order_id) return -1;
      if (!a.order_id && b.order_id) return 1;
      return b.status_rank - a.status_rank;
    });
    const target = group[0];
    for (const dup of group.slice(1)) {
      if (!isMerchantCompatible(target.merchant, dup.merchant)) continue;
      const tOrder = target.order_id?.trim().toLowerCase();
      const dOrder = dup.order_id?.trim().toLowerCase();
      if (tOrder && dOrder && tOrder !== dOrder) continue;

      mergeTwoRows(target, dup);
      mergedCount++;
    }
  }

  // 2. Deduplicate by order_id (including prefix matches for length >= 15)
  const rows2 = db.prepare('SELECT * FROM packages ORDER BY id ASC').all() as unknown as RawPackageRow[];
  const byOrder = new Map<string, RawPackageRow[]>();
  for (const r of rows2) {
    if (isValidOrderId(r.order_id)) {
      const raw = r.order_id!.trim().toLowerCase();
      let key = raw;
      for (const existingKey of byOrder.keys()) {
        if (
          (existingKey.startsWith(raw) || raw.startsWith(existingKey)) &&
          Math.min(existingKey.length, raw.length) >= 15
        ) {
          key = existingKey;
          break;
        }
      }
      if (!byOrder.has(key)) byOrder.set(key, []);
      byOrder.get(key)!.push(r);
    }
  }

  for (const [, group] of byOrder.entries()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => {
      if (a.tracking_number && !b.tracking_number) return -1;
      if (!a.tracking_number && b.tracking_number) return 1;
      return b.status_rank - a.status_rank;
    });
    const target = group[0];
    for (const dup of group.slice(1)) {
      if (!isMerchantCompatible(target.merchant, dup.merchant)) continue;

      // DO NOT MERGE if both records have distinct valid tracking numbers!
      // (They are separate shipments for the same multi-package order)
      const tTrack = isValidTrackingNumber(target.tracking_number) ? target.tracking_number!.trim().toUpperCase() : null;
      const dTrack = isValidTrackingNumber(dup.tracking_number) ? dup.tracking_number!.trim().toUpperCase() : null;
      if (tTrack && dTrack && tTrack !== dTrack) {
        const tAlts = parseAltTracking(target.alt_tracking_numbers).map((t) => t.toUpperCase());
        const dAlts = parseAltTracking(dup.alt_tracking_numbers).map((t) => t.toUpperCase());
        if (!tAlts.includes(dTrack) && !dAlts.includes(tTrack)) {
          // Distinct tracking numbers -> keep as separate packages!
          continue;
        }
      }

      mergeTwoRows(target, dup);
      mergedCount++;
    }
  }

  return { merged: mergedCount };
}

/**
 * Manually updates package status and rank (e.g. from UI "Mark Delivered" action).
 */
export function setPackageStatus(id: number, status: PackageStatus): boolean {
  const db = getDb();
  const rank = STATUS_RANKS[status] ?? 1;
  const res = db.prepare(`
    UPDATE packages SET
      status = ?,
      status_rank = ?,
      updated_at_iso = ?
    WHERE id = ?
  `).run(status, rank, new Date().toISOString(), id);

  return res.changes > 0;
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

export interface TrackedPackageExport {
  id: number;
  trackingNumber: string;
  carrier: string | null;
  merchant: string | null;
  itemSummary: string | null;
  orderId: string | null;
  status: PackageStatus;
  trackerRegistered: number;
}

export function format17TrackRemark(pkg: {
  merchant?: string | null;
  itemSummary?: string | null;
  orderId?: string | null;
}): string {
  const merchant = (pkg.merchant || '').trim();
  const summary = (pkg.itemSummary || '').trim();
  const orderId = (pkg.orderId || '').trim();

  let remark = '';
  if (merchant && summary) {
    remark = `[${merchant}] ${summary}`;
  } else if (merchant && orderId) {
    remark = `[${merchant}] Order #${orderId}`;
  } else if (summary) {
    remark = summary;
  } else if (orderId) {
    remark = `Order #${orderId}`;
  } else if (merchant) {
    remark = merchant;
  }

  // Remove control characters/newlines and limit to 200 chars (17TRACK max limit)
  remark = remark.replace(/[\r\n\t]+/g, ' ').trim();
  if (remark.length > 200) {
    remark = remark.slice(0, 197) + '...';
  }
  return remark;
}

export function getTrackedPackagesForExport(includeDelivered = true): TrackedPackageExport[] {
  const db = getDb();
  const query = includeDelivered
    ? `
      SELECT id, tracking_number, carrier, merchant, item_summary, order_id, status, tracker_registered
      FROM packages
      WHERE tracking_number IS NOT NULL AND tracking_number != ''
      ORDER BY id ASC
    `
    : `
      SELECT id, tracking_number, carrier, merchant, item_summary, order_id, status, tracker_registered
      FROM packages
      WHERE tracking_number IS NOT NULL AND tracking_number != ''
        AND status != 'delivered'
      ORDER BY id ASC
    `;

  const rows = db.prepare(query).all() as Array<{
    id: number;
    tracking_number: string;
    carrier: string | null;
    merchant: string | null;
    item_summary: string | null;
    order_id: string | null;
    status: PackageStatus;
    tracker_registered: number;
  }>;

  return rows.map((r) => ({
    id: r.id,
    trackingNumber: r.tracking_number,
    carrier: r.carrier,
    merchant: r.merchant,
    itemSummary: r.item_summary,
    orderId: r.order_id,
    status: r.status,
    trackerRegistered: r.tracker_registered ?? 0,
  }));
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
    SELECT id, status, status_rank FROM packages
    WHERE tracking_number = ? OR (alt_tracking_numbers IS NOT NULL AND alt_tracking_numbers LIKE ?)
    LIMIT 1
  `).get(update.trackingNumber, `%${update.trackingNumber}%`) as
    | { id: number; status: PackageStatus; status_rank: number }
    | undefined;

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
      last_event_time_iso = COALESCE(NULLIF(?, ''), last_event_time_iso),
      events_json = COALESCE(NULLIF(?, ''), events_json),
      estimated_delivery_iso = COALESCE(NULLIF(?, ''), estimated_delivery_iso),
      updated_at_iso = MAX(updated_at_iso, ?)
    WHERE id = ?
  `).run(
    update.carrier ?? '',
    nextStatus,
    nextRank,
    update.latestLocation ?? '',
    update.lastEventText ?? '',
    update.lastEventTimeIso ?? '',
    update.eventsJson ?? '',
    update.estimatedDeliveryIso ?? '',
    nowIso,
    existing.id
  );

  return true;
}
