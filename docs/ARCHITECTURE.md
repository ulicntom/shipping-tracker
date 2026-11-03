# System Architecture

## Overview

The **Shipping Tracker** is a zero-dependency TypeScript service that runs on Node.js 22+. It automatically discovers online orders and shipments from Gmail, extracts tracking details using Gemini 2.5 or regex fallbacks, tracks live transit progress via a 17TRACK consumer buyer account, and presents a clean, responsive web dashboard.

```mermaid
flowchart TD
    subgraph Ingestion ["1. Gmail Ingestion"]
        G[Gmail API] -->|Query: shipped/tracking/zásilka| F[fetchUnreadShippingEmails]
        F -->|MIME decode & clean HTML| E[Extracted Emails]
    end

    subgraph Extraction ["2. Data Extraction"]
        E -->|Check GEMINI_API_KEY & EXTRACTION_MODE| Decision{Mode?}
        Decision -->|Gemini Active| GM[Batch Gemini 2.5 Flash]
        Decision -->|Regex / Quota Saver| RX[Deterministic Regex Rules]
        GM -->|Structured JSON| P[Shipment Records]
        RX -->|Structured JSON| P
    end

    subgraph Reconciliation ["3. SQLite Reconciliation"]
        P --> R[reconcilePackage]
        R -->|Has tracking?| Active[Active Packages Table]
        R -->|No tracking / Pickup note| Misc[Misc / Manual Orders Table]
    end

    subgraph CarrierSync ["4. 17TRACK Live Sync"]
        Active -->|syncCarrierStatuses| API17[17TRACK Buyer OrderApi]
        API17 -->|In Transit / Checkpoints| Active
        API17 -->|Delivered| Del[Delivered Packages]
        API17 -->|Unknown Carrier / Unregistered| Misc
    end

    subgraph UI ["5. Web Dashboard"]
        Active --> UIWeb[Dashboard: Active Shipments]
        Misc --> UIWeb[Dashboard: Misc / Manual Orders]
        Del --> UIWeb[Dashboard: Delivered Shipments]
    end
```

---

## Data Flow & Pipeline Stages

### Stage 1: Ingestion (`src/gmail.ts`)
- **Query:** Ingests unread/unprocessed shipping emails matching standard keywords (English and Czech: `shipped`, `tracking`, `zásilka`, `balík`, `odesláno`, `doručení`).
- **Sanitization:** Cleans HTML bodies, strips scripts, styles, SVGs, and collapses whitespace to fit within extraction context limits without losing order identifiers or tracking links.
- **De-duplication:** Tracks processed email IDs in the `processed_emails` SQLite table so each email is ingested only once.

### Stage 2: Dual-Mode Extraction (`src/extractor.ts`)
1. **Google Gemini Mode:**
   - Emails are chunked and submitted to `gemini-2.5-flash` with a strict JSON schema.
   - Extracts: `isShipping`, `carrier`, `trackingNumber`, `orderId`, `merchant`, `itemSummary`, `orderedAtIso`, `estimatedDeliveryIso`, and `lastEventText`.
   - Built-in exponential backoff for HTTP 429/503 rate limits.
2. **Deterministic Regex Mode (`EXTRACTION_MODE=regex`):**
   - Fallback when Gemini is unavailable, unconfigured, or when offline mode is selected to conserve API quota.
   - Supports major international carriers (DHL, FedEx, UPS, DPD, GLS, YunExpress, PostNL) and Czech regional logistics (Zásilkovna, Balíkovna, Česká pošta, AlzaBox).
   - Deep URL identifier parser extracts tracking numbers directly from courier dispatch links (AliExpress `global.cainiao.com`, Uniqlo `tracking.europe.arvato.com`).

### Stage 3: Reconciliation Engine (`src/db.ts`)
- Implements strict 1-to-1 package identity to prevent disparate orders from cross-contaminating.
- **Identity Matching Priority:**
  1. Exact `tracking_number` match.
  2. Same `merchant` + non-null `order_id` match.
  3. Same `thread_id` only if neither tracking nor order ID has been allocated.
- **Misc Orders (`is_misc = 1`):** Untracked items (pickup notices, AlzaBox deliveries, Lítačka cards) are routed to a dedicated section. Subsequent emails update the description text without altering status.

### Stage 4: Live Carrier Sync (`src/carrier.ts`)
- Interacts directly with the 17TRACK consumer buyer portal API (`/buyer/orderApi/v1/order/...`).
- Logs in securely via RSA PKCS#1 v1.5 encryption and caches session cookies in memory.
- **Registration:** Automatically submits unregistered active tracking numbers.
- **Remarks:** Applies human-readable tags on 17TRACK (e.g. `[AliExpress] Baseus 100W Fast Charger`).
- **Live Statuses:** Fetches checkpoint descriptions, location, and maps 17TRACK numeric status codes (`FPackageState: 10` $\rightarrow$ `shipped`, `30` $\rightarrow$ `out_for_delivery`, `40` $\rightarrow$ `delivered`).
- **Cold-Start Rehydration:** On fresh deployments or new containers, pulls all active tracking numbers and remarks from 17TRACK back into SQLite.

### Stage 5: Web Dashboard & Controls (`src/server.ts`)
- Server-rendered HTML dashboard split into three clean sections:
  1. **Active Shipments:** Carrier, tracking number, expandable checkpoint timeline, and location.
  2. **Misc / Manual Orders:** Merchant, pickup details, AlzaBox PINs, action buttons (`Delivered`, `+ Track`, `✕ Delete`).
  3. **Delivered Shipments:** Archival records with `↩ Revert` support.
- REST endpoints for manual overrides:
  - `POST /api/sync`: Trigger immediate Gmail and carrier sync.
  - `POST /api/sync-17track`: Trigger 17TRACK cloud import and status poll.
  - `POST /api/packages/:id/status`: Update status (e.g., mark delivered or revert).
  - `POST /api/packages/:id/tracking`: Attach carrier code to a Misc order and promote it to Active.
  - `POST /api/packages/:id/misc`: Toggle package between Active and Misc.
  - `DELETE /api/packages/:id`: Remove package permanently.
