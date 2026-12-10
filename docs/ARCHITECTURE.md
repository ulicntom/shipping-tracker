# Architecture & Data Model

```mermaid
flowchart LR
    G[Gmail search<br/>gmail.ts] --> GM[Gemini batch<br/>extractor.ts]
    GM -->|not shipping| SKIP[mark processed]
    GM -->|no answer / error| LATER[left unprocessed,<br/>retried next sync]
    GM --> CS[consolidateShipments<br/>pipeline.ts]
    CS --> R[reconcilePackage<br/>db.ts]
    R --> DB[(SQLite)]
    DB --> C[17TRACK sync<br/>carrier.ts]
    C --> DB
    DB --> UI[Dashboard<br/>server.ts + views.ts]
```

The sync runs at startup, every 30 minutes, after a web Gmail login, and on demand (`POST /api/sync`, `npm run sync`). A flag stops two syncs from running at once.

## Extraction

- **Input text** (`gmail.ts`): the plain-text part when it has 100+ characters, otherwise the HTML through `cleanHtml`. That means tags, styles and scripts are stripped, numeric and common named entities are decoded, and zero-width characters (`&zwnj;` padding, soft hyphens, BOMs) are removed. The text is cut to `MAX_EMAIL_TEXT_CHARS` (8,000); the `[Extracted Link Data]` block with codes found in link URLs is appended *after* the cut, so it always survives.

- **Gemini** (`extractBatchWithGemini`): 5 emails per request with a JSON response schema. Calls are paced at least 4.2 s apart (free tier: 15 RPM), and 429/5xx responses get up to 3 retries that honour `Retry-After`. The model comes from `GEMINI_MODEL` (default `gemini-3.5-flash`).
- **Gemini is the only extractor.** There is no regex fallback; without `GEMINI_API_KEY`, emails are left unprocessed and only 17TRACK statuses refresh.
- **Gemini failures:** each Gemini batch of 5 is retried on 429/5xx, timeouts and network errors. Emails in a batch that still fails stay unprocessed and are retried on every sync, however long an outage lasts. An email left out of a *successful* answer is retried too, but after 3 such syncs it's logged and marked not shipping (`extraction_attempts` table), so it can't burn quota forever. Alternates Gemini reports are dropped when they equal the order ID, and they never merge a package that belongs to a different order.
- **One shipment per parcel** (`consolidateShipments` in `pipeline.ts`):
  - shipments with the same order ID collapse into one, with the code named in the subject or text as the main code;
  - a different code that the `[Extracted Link Data]` block pairs with the same order becomes an alternate. AliExpress names the current code in the text and an earlier one only in its tracking link.

  Reconciliation records these alternates and merges in any row that already holds one, such as a code restored from 17TRACK without an order.
- Placeholder identifiers (`N/A`, `Number`, …) are dropped, and status is set from the tracking number: `shipped` if there is one, `ordered` if not. Emails never decide delivery.

## Reconciliation

`reconcilePackage` applies one extracted shipment. The identity rules are under [Invariants](#invariants).

| Email has… | Matching package found | Result |
|---|---|---|
| tracking number already known (main or alternate) | by tracking | fill missing order/merchant/carrier, keep the longer item summary, merge every other row of the same order into it |
| new tracking number | by order or thread | it becomes the main code and the previous one moves to `alt_tracking_numbers`; other rows of the order are merged in; Misc orders are promoted to Active |
| new tracking number | none | new Active package, `shipped` |
| no tracking number | by order or thread | update note (`last_event_text`) and location; status unchanged |
| no tracking number | none | new Misc order, `ordered` (skipped when there is neither an order ID nor a merchant) |

Emails are applied oldest first, so "newest code wins" follows the real order of events.

**Merging rows of one order** (`mergeRows`):
- **Main code:** the newest code, judged by each row's latest carrier event.
- **Status:** taken from the rows holding that code, plus any manual status on rows that had no tracking code. Statuses from rows whose code became an alternate are dropped; a stale export-leg row is often archived as "delivered".
- **Everything else:** carrier, events and location come from the main code's row. The item summary keeps the longest text, and the order ID keeps the longest form.

`mergeSameOrderPackages` applies the one-order rule to the whole table. The cold start runs it after rebuilding from 17TRACK, where every code arrives as its own row; regular syncs don't need it, because `reconcilePackage` applies the rule to each email.

**Linked codes ("Same parcel as…")**: for a handover the emails can't tie together (the courier's email names no order), the user links the two rows with `linkSameParcel`:
- **Both rows have codes:** both stay tracked. The row with the chosen main code is the package. It drives the status and takes the order ID, the shop's name and the longer item summary. The other row gets `parent_id` and loses its order ID, so it can't match emails by order or be merged by it. The dashboard shows it as a `↳` line under the package.
- **Only one row has a code:** the two rows simply merge.
- **Emails:** an email about a linked code updates the package's details, but its codes and the email record stay on the linked row. Matches by thread that land on a linked row resolve to its package.
- **Status:** a linked code never changes the package's status. It is archived once the package is delivered.
- **Unlinking:** `unlinkParcel` makes it a package of its own again.

## SQLite schema

The file is `TRACKER_DB_PATH` (default `./tracker.sqlite`), opened in WAL mode with mode 0600. `initDb()` creates the tables if they don't exist. Render starts from an empty database on every deploy, so the only migration is one `ALTER TABLE` that adds `parent_id` to older local databases.

### `packages`

| Column | Notes |
|---|---|
| `id` | autoincrement |
| `thread_id` | Gmail thread of the emails that created or updated the row |
| `order_id` | merchant order reference |
| `tracking_number` | unique when non-empty |
| `alt_tracking_numbers` | JSON array of earlier codes (carrier handovers) |
| `carrier`, `merchant`, `item_summary` | |
| `status` | `ordered`, `shipped`, `out_for_delivery`, `delivered` or `exception` |
| `latest_location`, `last_event_text`, `last_event_time_iso` | latest carrier event; for Misc orders, `last_event_text` is the email note (pickup PIN, …) |
| `events_json` | JSON array of `{ timeIso, description, location }` checkpoints |
| `updated_at_iso` | ISO-8601: last email, carrier event or manual edit that touched the row |
| `carrier_checked_at_iso` | when 17TRACK last queried the carrier (`FCompleteUpdate`), shown as **checked** |
| `is_misc` | 0/1: Misc/manual order |
| `misc_pinned` | 0/1: moved to Manual by hand, so carrier sync won't promote it back |
| `is_hidden` | 0/1: hidden from the dashboard (still synced) |
| `parent_id` | set on a linked code's row: the package it belongs to ("Same parcel as…") |

### `package_emails`

`package_id`, `gmail_message_id` (together the PK), `thread_id`, `subject`, `sender`, `received_at_iso`. These are the emails that fed each package, shown on the dashboard with Gmail links. A merge hands them to the surviving row. After a redeploy, only the cold start's 30-day re-read comes back.

### `processed_emails`

`gmail_message_id` (PK), `received_at_iso`, `is_shipping`. Each email is extracted only once.

### `extraction_attempts`

`gmail_message_id` (PK) and `attempts`: syncs in which Gemini gave no answer for that email (see Extraction).

### `auth_tokens`

A single row (`id = 1`) with `encrypted_payload` (AES-256-GCM `iv:tag:ciphertext` of `{ accessToken, refreshToken }`) and `expires_at_ms`. When the table is empty, `GMAIL_REFRESH_TOKEN` is used to bootstrap.

## HTTP API

When `DASHBOARD_PASSWORD` is set, every route except `/api/health` and `/login` requires a session cookie from `/login` (or, for scripts, a Basic auth header with the same password). Without one, pages redirect to `/login` and `/api/*` answers `401` JSON. Writes from another origin get `403`.

| Route | Purpose |
|---|---|
| `GET /` | dashboard |
| `GET`/`POST /login`, `POST /logout` | sign in with `DASHBOARD_PASSWORD` / sign out |
| `GET /api/health` | health check (use this for uptime pings) |
| `GET /api/packages` | all packages as JSON |
| `POST /api/packages/:id/status` | `{ status }`: Mark Delivered / Revert |
| `POST /api/packages/:id/tracking` | `{ trackingNumber }`: assign a code, promote Misc to Active |
| `POST /api/packages/:id/order` | `{ orderId }`: link a package to an order ("Set order #"); rows of that order merge into one |
| `POST /api/packages/:id/misc` | `{ isMisc }`: move between Active and Manual by hand (pinned) |
| `POST /api/packages/:id/hidden` | `{ hidden }`: hide from or return to the dashboard |
| `POST /api/packages/:id/same-parcel` | `{ otherId, mainCode? }`: "Same parcel as…", link two rows into one package |
| `DELETE /api/packages/:id/same-parcel` | unlink a linked code |
| `DELETE /api/packages/:id` | delete |
| `POST /api/sync` | run the sync now |
| `POST /api/sync-17track` | push packages and remarks to 17TRACK (`importDbPackagesTo17Track`) |
| `GET /auth/google`, `GET /oauth2callback` | web Gmail login (one-time `state`) |

## Invariants

1. **No runtime dependencies.** Only the Node standard library (`node:sqlite`, `node:crypto`, `node:http`, `fetch`).
2. **17TRACK owns live status.**
   - Emails create packages, attach tracking numbers and update notes. They never set `delivered` and never move a status backwards. The one status change they can make is promoting a Misc order (`ordered`) to `shipped` when a tracking number arrives.
   - A delivered package is never moved back by carrier sync; only the user can revert it.
3. **Identity** (`reconcilePackage` / `findMatch` in `db.ts`). An email shipment matches, in this order:
   1. its tracking number, case-insensitive, including earlier codes in `alt_tracking_numbers`;
   2. the same order ID (`sameOrderId`: equal, or a prefix match for IDs of 15+ characters) from a compatible merchant;
   3. the same Gmail thread, a compatible merchant, and no conflicting order ID.

   Also:
   - An "order ID" that equals a tracking code we already track is treated as that tracking number (courier emails).
   - Merchants are compatible unless they are two different known retailers, or a retailer versus a courier (`rules.ts`).
   - A match on a linked code's row (below) stands for its package: the email updates the package's details, while its codes and the email record stay on the linked row.
4. **One order from one merchant is one package.** Every tracking code seen for it lives on one row.
   - **Main code:** a new code from an email becomes the main code. When existing rows merge, the main code is the one with the latest carrier event (then the latest update), unless an email names one as current. Earlier codes go in `alt_tracking_numbers`.
   - **Status of a merged row:** comes from the main code's row, plus manual statuses on rows without codes.
   - **Alternate codes** never change status. An email's alternate code merges in a row that already holds it, unless that row belongs to a different order.
   - **No carrier-specific patterns** decide any of this.
   - **Linked codes** (`parent_id`): when a handover can't be tied together from emails, the dashboard's "Same parcel as…" links the two rows (`linkSameParcel`).
     - Both codes stay tracked. The chosen main code's row is the package: it holds the order, the merchant and the status.
     - The linked row has no order ID, never changes the package's status and never moves to Misc. The dashboard shows it as a `↳` line under the package.
     - If one of the two rows has no code, they simply merge.
5. **Misc orders** (`is_misc = 1`): no usable tracking number, or one that 17TRACK rejected or has listed as invalid (`FTrackStateType` 0) for 3+ days. The dashboard's "→ Manual" also puts a perfectly trackable package here by hand.
   - Their status is manual; emails only update the note.
   - They're promoted to Active by "+ Track", a later email with a code, or their code becoming trackable — **unless `misc_pinned = 1`**, which is how a hand-made move survives the next sync. A hand-assigned code ("+ Track") clears the pin. Sync's own demotions never set it, so an invalid code that starts working still returns to Active on its own.
   - A pinned order keeps its `[misc]` remark while still active, so a cold start restores it as Manual instead of as a shipment.
6. **Hidden packages** (`is_hidden = 1`): kept out of all three tables by the dashboard's "Hide", reachable again from the collapsed "Hidden" section. They keep syncing and keep their tracking number; this is presentation only, and it is **local state that a Render redeploy wipes**.
7. **17TRACK account housekeeping.** Sync archives:
   - alternate codes, with remark `… [moved to <main code>]`;
   - codes of delivered packages, and the linked codes of delivered packages;
   - confirmed-invalid codes of Misc orders, with remark `… [misc]`.

   Codes not in the DB are never touched.
8. **Remarks are persistent state.** Format: `[Merchant] Item {order} [tag]`. They're the only per-code data that survives a Render redeploy: the DB is wiped on every deploy, and the cold start rebuilds packages from 17TRACK (merchant, item, order, `[moved to]`, `[misc]`, `[part of]` for linked codes) and then re-reads 30 days of email. Package emails (`package_emails`) come back only for that 30-day window. **Changing the format is a breaking change**; keep `parseRemark` able to read old remarks.
9. **Validation lives in one place.** `rules.ts` holds placeholder-word lists, `isValidTrackingNumber`/`isValidOrderId`, `sameOrderId`, and the merchant/courier knowledge.
10. **Security.**
   - OAuth tokens are AES-256-GCM encrypted in SQLite (`TOKEN_ENCRYPTION_KEY`).
   - `DASHBOARD_PASSWORD` turns on a login for everything except `/api/health` (the route for keep-warm pings) and `/login`. It must be set on any public deployment.
   - Sessions are stateless (`session.ts`): a cookie with an expiry HMAC-signed by a key derived from the password, so they survive redeploys and a password change signs everyone out. A Basic auth header with the password is also accepted, for scripts.
   - Non-GET requests whose `Origin` is another host are rejected (cookie auth makes CSRF possible).
   - The OAuth login uses a one-time `state`.

## Statuses

`ordered` → `shipped` → `out_for_delivery` → `delivered`, plus `exception`. `STATUS_RANKS` (`types.ts`) is derived and never stored. `exception` ranks with `shipped`, so it never outranks `delivered`.

## Source layout

```
src/
  pipeline.ts   syncPipeline, extractEmails, consolidateShipments, ingestEmails (retry/skip of unanswered emails)
  gmail.ts      Gmail search/fetch, MIME + HTML cleaning, link ID extraction
  extractor.ts  Gemini batch extraction (prompt, schema, pacing, retries, per-batch failure)
  rules.ts      tracking/order validation, sameOrderId, merchant/courier compatibility
  db.ts         schema, reconcilePackage/findMatch/mergeRows, linked codes, package emails, carrier updates, cold-start order merge
  carrier.ts    17TRACK buyer-account client: login, list (paginated), add, remark, archive, rehydrate
  server.ts     HTTP routes, login gate, OAuth web login
  session.ts    signed session cookies for DASHBOARD_PASSWORD
  views.ts      dashboard + login HTML, 17TRACK and Gmail links
  oauth.ts      Google OAuth: Connect Gmail login, access-token refresh
  crypto.ts     AES-256-GCM helpers
  time.ts       DISPLAY_TZ, zone-less carrier timestamps, dashboard formatting (never the host zone)
  types.ts      shared types, STATUS_RANKS
public/         app.js (dashboard client script), style.css, sw.js (service worker), manifest, icons
                served only through the STATIC_FILES allowlist in server.ts
scripts/        fetch-emails.ts (`npm run extract:month`)
tests/          one file per module, plus pipeline.test.ts
docs/           ARCHITECTURE.md (data model), 17TRACK_INTEGRATION.md, DEVELOPMENT_AND_OPERATIONS.md
```
