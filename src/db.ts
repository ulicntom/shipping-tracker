import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import type { OAuthTokens } from './types.ts';

let currentDb: DatabaseSync | null = null;
let customKey: Buffer | null = null;

function getEncryptionKey(): Buffer {
  if (customKey) {
    return customKey;
  }
  const envKey = process.env.TOKEN_ENCRYPTION_KEY;
  if (envKey) {
    if (envKey.length === 64) {
      return Buffer.from(envKey, 'hex');
    }
    return scryptSync(envKey, 'shipping-tracker-salt', 32);
  }
  // Deterministic local fallback if no key is provided in environment
  return scryptSync('shipping-tracker-dev-key', 'shipping-tracker-salt', 32);
}

export function setEncryptionKey(key?: string | Buffer | null): void {
  if (!key) {
    customKey = null;
    return;
  }
  if (Buffer.isBuffer(key)) {
    customKey = key;
  } else if (key.length === 64) {
    customKey = Buffer.from(key, 'hex');
  } else {
    customKey = scryptSync(key, 'shipping-tracker-salt', 32);
  }
}

function encryptTokenPayload(payload: { accessToken: string; refreshToken: string }): {
  encrypted: string;
  iv: string;
  authTag: string;
} {
  const key = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const jsonStr = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
  return {
    encrypted: encrypted.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
  };
}

function decryptTokenPayload(
  encryptedHex: string,
  ivHex: string,
  authTagHex: string
): { accessToken: string; refreshToken: string } {
  const key = getEncryptionKey();
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, 'hex')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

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
    CREATE TABLE IF NOT EXISTS auth_tokens (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      encrypted_tokens TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS processed_emails (
      gmail_message_id TEXT PRIMARY KEY,
      received_at_iso TEXT NOT NULL,
      is_shipping INTEGER NOT NULL CHECK (is_shipping IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gmail_message_id TEXT UNIQUE,
      tracking_number TEXT,
      carrier TEXT,
      merchant TEXT,
      item_summary TEXT,
      status TEXT,
      received_at_iso TEXT
    );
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
  const stmt = db.prepare(
    'SELECT encrypted_tokens, iv, auth_tag, expires_at_ms FROM auth_tokens WHERE id = 1'
  );
  const row = stmt.get() as
    | { encrypted_tokens: string; iv: string; auth_tag: string; expires_at_ms: number }
    | undefined;

  if (!row) {
    return null;
  }

  try {
    const { accessToken, refreshToken } = decryptTokenPayload(
      row.encrypted_tokens,
      row.iv,
      row.auth_tag
    );
    return {
      accessToken,
      refreshToken,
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
  const { encrypted, iv, authTag } = encryptTokenPayload({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
  });

  const stmt = db.prepare(`
    INSERT INTO auth_tokens (id, encrypted_tokens, iv, auth_tag, expires_at_ms)
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      encrypted_tokens = excluded.encrypted_tokens,
      iv = excluded.iv,
      auth_tag = excluded.auth_tag,
      expires_at_ms = excluded.expires_at_ms
  `);

  stmt.run(encrypted, iv, authTag, tokens.expiresAtMs);
}
