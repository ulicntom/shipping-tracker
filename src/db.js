"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setEncryptionKey = setEncryptionKey;
exports.initDb = initDb;
exports.getDb = getDb;
exports.closeDb = closeDb;
exports.isEmailProcessed = isEmailProcessed;
exports.markEmailProcessed = markEmailProcessed;
exports.getTokens = getTokens;
exports.saveTokens = saveTokens;
var node_sqlite_1 = require("node:sqlite");
var node_crypto_1 = require("node:crypto");
var node_fs_1 = require("node:fs");
var currentDb = null;
var customKey = null;
function getEncryptionKey() {
    if (customKey) {
        return customKey;
    }
    var envKey = process.env.TOKEN_ENCRYPTION_KEY;
    if (envKey) {
        if (envKey.length === 64) {
            return Buffer.from(envKey, 'hex');
        }
        return (0, node_crypto_1.scryptSync)(envKey, 'shipping-tracker-salt', 32);
    }
    // Deterministic local fallback if no key is provided in environment
    return (0, node_crypto_1.scryptSync)('shipping-tracker-dev-key', 'shipping-tracker-salt', 32);
}
function setEncryptionKey(key) {
    if (!key) {
        customKey = null;
        return;
    }
    if (Buffer.isBuffer(key)) {
        customKey = key;
    }
    else if (key.length === 64) {
        customKey = Buffer.from(key, 'hex');
    }
    else {
        customKey = (0, node_crypto_1.scryptSync)(key, 'shipping-tracker-salt', 32);
    }
}
function encryptTokenPayload(payload) {
    var key = getEncryptionKey();
    var iv = (0, node_crypto_1.randomBytes)(12);
    var cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', key, iv);
    var jsonStr = JSON.stringify(payload);
    var encrypted = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
    return {
        encrypted: encrypted.toString('hex'),
        iv: iv.toString('hex'),
        authTag: cipher.getAuthTag().toString('hex'),
    };
}
function decryptTokenPayload(encryptedHex, ivHex, authTagHex) {
    var key = getEncryptionKey();
    var decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    var decrypted = Buffer.concat([
        decipher.update(Buffer.from(encryptedHex, 'hex')),
        decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8'));
}
function initDb(dbPath) {
    if (dbPath === void 0) { dbPath = process.env.TRACKER_DB_PATH || 'tracker.sqlite'; }
    if (currentDb) {
        currentDb.close();
    }
    currentDb = new node_sqlite_1.DatabaseSync(dbPath);
    // Enforce secure permissions (0600) on local SQLite file
    if (dbPath !== ':memory:' && (0, node_fs_1.existsSync)(dbPath)) {
        try {
            (0, node_fs_1.chmodSync)(dbPath, 384);
        }
        catch (_a) {
            // Ignore in environments where chmod is unsupported
        }
    }
    currentDb.exec("\n    CREATE TABLE IF NOT EXISTS auth_tokens (\n      id INTEGER PRIMARY KEY CHECK (id = 1),\n      encrypted_tokens TEXT NOT NULL,\n      iv TEXT NOT NULL,\n      auth_tag TEXT NOT NULL,\n      expires_at_ms INTEGER NOT NULL\n    );\n\n    CREATE TABLE IF NOT EXISTS processed_emails (\n      gmail_message_id TEXT PRIMARY KEY,\n      received_at_iso TEXT NOT NULL,\n      is_shipping INTEGER NOT NULL CHECK (is_shipping IN (0, 1))\n    );\n\n    CREATE TABLE IF NOT EXISTS packages (\n      id INTEGER PRIMARY KEY AUTOINCREMENT,\n      gmail_message_id TEXT UNIQUE,\n      tracking_number TEXT,\n      carrier TEXT,\n      merchant TEXT,\n      item_summary TEXT,\n      status TEXT,\n      received_at_iso TEXT\n    );\n  ");
    return currentDb;
}
function getDb() {
    if (!currentDb) {
        return initDb();
    }
    return currentDb;
}
function closeDb() {
    if (currentDb) {
        currentDb.close();
        currentDb = null;
    }
}
function isEmailProcessed(id) {
    var db = getDb();
    var stmt = db.prepare('SELECT 1 FROM processed_emails WHERE gmail_message_id = ?');
    var row = stmt.get(id);
    return row !== undefined;
}
function markEmailProcessed(id, receivedAtIso, isShipping) {
    var db = getDb();
    var stmt = db.prepare("\n    INSERT INTO processed_emails (gmail_message_id, received_at_iso, is_shipping)\n    VALUES (?, ?, ?)\n    ON CONFLICT(gmail_message_id) DO UPDATE SET\n      received_at_iso = excluded.received_at_iso,\n      is_shipping = excluded.is_shipping\n  ");
    stmt.run(id, receivedAtIso, isShipping ? 1 : 0);
}
function getTokens() {
    var db = getDb();
    var stmt = db.prepare('SELECT encrypted_tokens, iv, auth_tag, expires_at_ms FROM auth_tokens WHERE id = 1');
    var row = stmt.get();
    if (!row) {
        return null;
    }
    try {
        var _a = decryptTokenPayload(row.encrypted_tokens, row.iv, row.auth_tag), accessToken = _a.accessToken, refreshToken = _a.refreshToken;
        return {
            accessToken: accessToken,
            refreshToken: refreshToken,
            expiresAtMs: Number(row.expires_at_ms),
        };
    }
    catch (err) {
        throw new Error("Failed to decrypt OAuth tokens from database. Verify TOKEN_ENCRYPTION_KEY: ".concat(err instanceof Error ? err.message : String(err)));
    }
}
function saveTokens(tokens) {
    var db = getDb();
    var _a = encryptTokenPayload({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
    }), encrypted = _a.encrypted, iv = _a.iv, authTag = _a.authTag;
    var stmt = db.prepare("\n    INSERT INTO auth_tokens (id, encrypted_tokens, iv, auth_tag, expires_at_ms)\n    VALUES (1, ?, ?, ?, ?)\n    ON CONFLICT(id) DO UPDATE SET\n      encrypted_tokens = excluded.encrypted_tokens,\n      iv = excluded.iv,\n      auth_tag = excluded.auth_tag,\n      expires_at_ms = excluded.expires_at_ms\n  ");
    stmt.run(encrypted, iv, authTag, tokens.expiresAtMs);
}
