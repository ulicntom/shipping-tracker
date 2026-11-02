# Walkthrough: `src/db.ts`

File path: [`src/db.ts`](file:///home/tomas/Projects/shipping-tracker/src/db.ts)

This file manages SQLite persistence with Node's native `node:sqlite` (`DatabaseSync`), enforcing strict `chmod 0600` permissions and AES-256-GCM encryption at rest via `node:crypto`.

---

### Lines 1–4: Imports
```typescript
1: import { DatabaseSync } from 'node:sqlite';
2: import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
3: import { chmodSync, existsSync } from 'node:fs';
4: import type { OAuthTokens } from './types.ts';
```
- **Line 1**: Imports Node's built-in synchronous SQLite database engine (`DatabaseSync`).
- **Line 2**: Imports cryptographic primitives: ciphers, decipher, random byte generator for IVs, and key derivation (`scryptSync`).
- **Line 3**: Imports filesystem tools to enforce permission modes (`chmodSync`) and verify file existence (`existsSync`).
- **Line 4**: Imports the `OAuthTokens` type definition.

---

### Lines 6–22: Module State & Encryption Key Management
```typescript
6: let currentDb: DatabaseSync | null = null;
7: let customKey: Buffer | null = null;
8: 
9: function getEncryptionKey(): Buffer {
10:   if (customKey) {
11:     return customKey;
12:   }
13:   const envKey = process.env.TOKEN_ENCRYPTION_KEY;
14:   if (envKey) {
15:     if (envKey.length === 64) {
16:       return Buffer.from(envKey, 'hex');
17:     }
18:     return scryptSync(envKey, 'shipping-tracker-salt', 32);
19:   }
20:   // Deterministic local fallback if no key is provided in environment
21:   return scryptSync('shipping-tracker-dev-key', 'shipping-tracker-salt', 32);
22: }
```
- **Lines 6–7**: Holds the active `DatabaseSync` connection and an optional in-memory override key (used by unit tests).
- **Lines 9–22**: Resolves a 32-byte key for AES-256:
  - If a 64-char hex key is provided in `.env`, parses it directly into a 32-byte Buffer.
  - If any other string is provided, derives 32 bytes using `scryptSync`.
  - If unset, uses a deterministic development fallback so tests run without crashing.

---

### Lines 24–36: `setEncryptionKey`
```typescript
export function setEncryptionKey(key?: string | Buffer | null): void { ... }
```
- **Lines 24–36**: Allows tests to inject an isolated encryption key or reset it back to environment default.

---

### Lines 38–68: AES-256-GCM Encrypt & Decrypt Helpers
```typescript
38: function encryptTokenPayload(payload: { accessToken: string; refreshToken: string }): {
39:   encrypted: string;
40:   iv: string;
41:   authTag: string;
42: } {
43:   const key = getEncryptionKey();
44:   const iv = randomBytes(12);
45:   const cipher = createCipheriv('aes-256-gcm', key, iv);
46:   const jsonStr = JSON.stringify(payload);
47:   const encrypted = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
48:   return {
49:     encrypted: encrypted.toString('hex'),
50:     iv: iv.toString('hex'),
51:     authTag: cipher.getAuthTag().toString('hex'),
52:   };
53: }
```
- **Lines 38–53**: Encrypts `{ accessToken, refreshToken }` before writing to disk:
  - Generates a fresh random 12-byte (96-bit) IV for every encryption call.
  - Encrypts JSON string with `aes-256-gcm`.
  - Captures the 16-byte authentication tag from GCM mode to prevent tampering.

```typescript
55: function decryptTokenPayload(
56:   encryptedHex: string,
57:   ivHex: string,
58:   authTagHex: string
59: ): { accessToken: string; refreshToken: string } {
60:   const key = getEncryptionKey();
61:   const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
62:   decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
63:   const decrypted = Buffer.concat([
64:     decipher.update(Buffer.from(encryptedHex, 'hex')),
65:     decipher.final(),
66:   ]);
67:   return JSON.parse(decrypted.toString('utf8'));
68: }
```
- **Lines 55–68**: Decrypts the token payload from hex strings, verifying the authentication tag. If ciphertext or tag does not match the key, `decipher.final()` throws an authentication error.

---

### Lines 70–114: Database Initialization (`initDb`)
```typescript
70: export function initDb(dbPath: string = process.env.TRACKER_DB_PATH || 'tracker.sqlite'): DatabaseSync {
71:   if (currentDb) {
72:     currentDb.close();
73:   }
74: 
75:   currentDb = new DatabaseSync(dbPath);
76: 
77:   // Enforce secure permissions (0600) on local SQLite file
78:   if (dbPath !== ':memory:' && existsSync(dbPath)) {
79:     try {
80:       chmodSync(dbPath, 0o600);
81:     } catch {
82:     }
83:   }
```
- **Lines 70–84**: Opens SQLite database connection.
  - Defaults to `tracker.sqlite` or custom path / `:memory:`.
  - Sets file mode to `0600` (`-rw-------`) so only the current OS user has access.

```typescript
86:   currentDb.exec(`
87:     CREATE TABLE IF NOT EXISTS auth_tokens (
88:       id INTEGER PRIMARY KEY CHECK (id = 1),
89:       encrypted_tokens TEXT NOT NULL,
90:       iv TEXT NOT NULL,
91:       auth_tag TEXT NOT NULL,
92:       expires_at_ms INTEGER NOT NULL
93:     );
94: 
95:     CREATE TABLE IF NOT EXISTS processed_emails (
96:       gmail_message_id TEXT PRIMARY KEY,
97:       received_at_iso TEXT NOT NULL,
98:       is_shipping INTEGER NOT NULL CHECK (is_shipping IN (0, 1))
99:     );
100: 
101:     CREATE TABLE IF NOT EXISTS packages (
102:       id INTEGER PRIMARY KEY AUTOINCREMENT,
103:       gmail_message_id TEXT UNIQUE,
104:       tracking_number TEXT,
105:       carrier TEXT,
106:       merchant TEXT,
107:       item_summary TEXT,
108:       status TEXT,
109:       received_at_iso TEXT
110:     );
111:   `);
```
- **Lines 86–111**: Creates the tables:
  - `auth_tokens`: Single row (`CHECK (id = 1)`) storing encrypted tokens, IV, tag, and expiry.
  - `processed_emails`: Tracks processed Gmail message IDs to prevent duplicate fetches.
  - `packages`: Holds parsed shipment and carrier tracking data.

---

### Lines 116–135: Connection Access & `isEmailProcessed`
```typescript
130: export function isEmailProcessed(id: string): boolean {
131:   const db = getDb();
132:   const stmt = db.prepare('SELECT 1 FROM processed_emails WHERE gmail_message_id = ?');
133:   const row = stmt.get(id);
134:   return row !== undefined;
135: }
```
- **Lines 130–135**: Prepared statement helper. Returns `true` if `id` exists in `processed_emails`, avoiding re-fetching.

---

### Lines 137–147: `markEmailProcessed`
```typescript
137: export function markEmailProcessed(id: string, receivedAtIso: string, isShipping: boolean): void {
138:   const db = getDb();
139:   const stmt = db.prepare(`
140:     INSERT INTO processed_emails (gmail_message_id, received_at_iso, is_shipping)
141:     VALUES (?, ?, ?)
142:     ON CONFLICT(gmail_message_id) DO UPDATE SET
143:       received_at_iso = excluded.received_at_iso,
144:       is_shipping = excluded.is_shipping
145:   `);
146:   stmt.run(id, receivedAtIso, isShipping ? 1 : 0);
147: }
```
- **Lines 137–147**: Upserts a message ID into `processed_emails` with timestamp and shipping boolean.

---

### Lines 149–198: `getTokens` & `saveTokens`
```typescript
149: export function getTokens(): OAuthTokens | null { ... }
180: export function saveTokens(tokens: OAuthTokens): void { ... }
```
- **Lines 149–178**: Queries row `id = 1`, decrypts tokens, and returns `OAuthTokens` or `null`.
- **Lines 180–198**: Encrypts `accessToken` and `refreshToken` and runs an upsert into row `id = 1`.
