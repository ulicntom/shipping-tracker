# Database Schema & Migrations

The database is built on Node.js 22's native `node:sqlite` (`DatabaseSync`), requiring zero external native drivers or compile-time binaries.

The default file path is `./tracker.sqlite`, configurable via `TRACKER_DB_PATH`.

---

## 1. Tables

### `packages`
Stores discovered orders, shipments, tracking metadata, checkpoints, and current status.

| Column | Type | Default | Description |
|---|---|---|---|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | — | Internal unique surrogate identifier |
| `thread_id` | `TEXT` | `NULL` | Gmail email thread ID associated with the shipment |
| `last_gmail_message_id` | `TEXT` | `NULL` | Most recent Gmail message ID updating this package |
| `order_id` | `TEXT` | `NULL` | Merchant order reference (e.g., `#3077416781427671`, `MC#69229`) |
| `tracking_number` | `TEXT UNIQUE` | `NULL` | Primary carrier tracking code (e.g. `1Z...`, `YT...`) |
| `carrier` | `TEXT NOT NULL` | `'Unknown'` | Carrier or courier service (e.g. `YunExpress`, `DHL`, `AlzaBox`) |
| `merchant` | `TEXT` | `NULL` | Vendor or merchant name (e.g. `AliExpress`, `Uniqlo`, `Alza.cz`) |
| `item_summary` | `TEXT` | `NULL` | Extracted product summary or description |
| `status` | `TEXT NOT NULL` | `'ordered'` | Current status (`ordered`, `shipped`, `out_for_delivery`, `delivered`, `exception`) |
| `status_rank` | `INTEGER NOT NULL` | `1` | Numeric priority representing status progression |
| `latest_location` | `TEXT` | `NULL` | Latest known geographic location (e.g. `LIEGE, AVALON, BE`) |
| `ordered_at_iso` | `TEXT` | `NULL` | ISO-8601 timestamp of order placement |
| `updated_at_iso` | `TEXT NOT NULL` | — | ISO-8601 timestamp of the most recent record modification |
| `estimated_delivery_iso`| `TEXT` | `NULL` | ISO-8601 timestamp of estimated delivery |
| `tracker_registered` | `INTEGER NOT NULL` | `0` | Boolean (0/1): whether package was registered in 17TRACK |
| `last_event_text` | `TEXT` | `NULL` | Most recent event note, checkpoint description, or pickup PIN |
| `last_event_time_iso` | `TEXT` | `NULL` | ISO-8601 timestamp of latest carrier event |
| `alt_tracking_numbers` | `TEXT` | `NULL` | JSON string array of previous or alternate tracking codes |
| `events_json` | `TEXT` | `NULL` | JSON array of checkpoint history `[{ timeIso, description, location }]` |
| `is_misc` | `INTEGER NOT NULL` | `0` | Boolean (0/1): `1` for untracked / manual pickup orders; `0` for live active shipments |

---

### `processed_emails`
Prevents duplicate ingestion of previously analyzed emails.

| Column | Type | Default | Description |
|---|---|---|---|
| `message_id` | `TEXT PRIMARY KEY` | — | Gmail message identifier |
| `processed_at_iso` | `TEXT NOT NULL` | — | ISO-8601 timestamp of ingestion |

---

### `tokens`
Persists encrypted OAuth2 refresh and access tokens. Only a single row (`id = 1`) is maintained.

| Column | Type | Default | Description |
|---|---|---|---|
| `id` | `INTEGER PRIMARY KEY CHECK (id = 1)` | `1` | Enforces single-row singleton pattern |
| `encrypted_tokens` | `TEXT NOT NULL` | — | AES-256-GCM ciphertext payload |
| `updated_at_iso` | `TEXT NOT NULL` | — | ISO-8601 timestamp of token save/refresh |

---

## 2. Status Progression & Ranking

Package progression is governed by `STATUS_RANKS` in [`src/types.ts`](file:///home/tomas/Projects/shipping-tracker/src/types.ts):

```ts
export const STATUS_RANKS: Record<PackageStatus, number> = {
  ordered: 1,
  shipped: 2,
  out_for_delivery: 3,
  delivered: 4,
  exception: 5,
};
```

### Invariants:
1. **Delivered Protection:** Once a package reaches `status: 'delivered'` (`status_rank: 4`), carrier sync will **not** downgrade it to `shipped` or `exception`.
2. **Exception Clearing:** When 17TRACK confirms a package is actively moving in transit (`FPackageState: 10`), it updates to `status: 'shipped'`, automatically clearing transient delivery exceptions.
3. **Manual Overrides:** The user may manually revert any package using `revertStatus` or `POST /api/packages/:id/status`.

---

## 3. Security: Token Encryption at Rest

OAuth2 tokens in `tokens.encrypted_tokens` are encrypted using AES-256-GCM via Node's `node:crypto`:
- **Key:** Sourced from `process.env.TOKEN_ENCRYPTION_KEY` (a 64-character hex string representing 32 bytes).
- **Format:** `ivHex:authTagHex:ciphertextHex`.
- **Integrity:** The 16-byte authentication tag guarantees detection of tampering or corrupted storage.

---

## 4. Automatic Migrations (`initDb()`)

Database schema migrations execute idempotently on startup within [`initDb()`](file:///home/tomas/Projects/shipping-tracker/src/db.ts):
- Checks for missing columns (`is_misc`, `last_event_text`, `events_json`, `alt_tracking_numbers`, `last_event_time_iso`) and executes `ALTER TABLE packages ADD COLUMN ...` via `PRAGMA table_info(packages)`.
- Reconciles orphaned indexes and preserves backward compatibility across upgrades.
