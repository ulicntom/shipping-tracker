# 17TRACK Cloud Integration

The tracker synchronizes directly with a free **17TRACK Consumer Account** (buyer portal) at [buyer.17track.net](https://buyer.17track.net). This provides real-time carrier checkpoints, automatic carrier detection, push-based delivery statuses, and cloud backups without requiring an enterprise API subscription.

---

## 1. Authentication & Session Management

17TRACK buyer login uses RSA-encrypted passwords:
1. **Public Key:** 17TRACK's buyer portal exposes a 2048-bit RSA public key (`MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3Q32xS+bV5k...`).
2. **Encryption:** [`rsaEncryptPassword()`](file:///home/tomas/Projects/shipping-tracker/src/carrier.ts) encrypts the password with RSA PKCS#1 v1.5 padding using Node's `node:crypto.publicEncrypt`.
3. **Session Cookies:** The server calls `https://buyer.17track.net/buyer/orderApi/v1/user/login` and caches the returned session cookies (`_yq_bid`, `_yq_bsid`, etc.) in memory.
4. **Auto Re-login:** When a session cookie expires or returns `res.status === 401`, the system calls `reset17TrackBuyerSession()` and re-authenticates automatically.

---

## 2. API Endpoints

All calls are routed to `https://buyer.17track.net/buyer/orderApi/v1/...` with JSON payloads:

### Registration (`/order/addBatchOrder`)
Submits new tracking numbers to the user's 17TRACK account.
```json
{
  "orderList": [
    {
      "orderNumber": "YT2630200704530542",
      "carrier": 0
    }
  ]
}
```
*Note:* Setting `carrier: 0` triggers 17TRACK's auto-carrier detection. If 17TRACK does not recognize or track the number, the system automatically tags the order as `is_misc = 1`.

### Remark Labeling (`/order/setTagBatch`)
Applies custom remarks so shipments are clearly identified in both 17TRACK mobile apps and web views:
```json
{
  "orderList": [
    {
      "orderNumber": "YT2630200704530542",
      "tag": "[MCHOSE] Wireless Gaming Mouse"
    }
  ]
}
```
Formatted via [`format17TrackRemark(merchant, items)`](file:///home/tomas/Projects/shipping-tracker/src/carrier.ts) (max length: 200 chars).

### Querying Checkpoints (`/order/queryOrderPageList`)
Queries active tracking progress, event logs, latest location, and package status.
```json
{
  "page": { "num": 1, "size": 100 },
  "order": { "isArchived": 0 }
}
```

### Archiving (`/order/archived`)
Archives delivered packages on 17TRACK once completed, keeping the active tracking view clean.
```json
{
  "orderNumbers": ["4037864535"]
}
```

---

## 3. Status Mapping

17TRACK represents package states using numeric integers in `FPackageState`:

| 17TRACK Code | Internal Status | Description |
|:---:|---|---|
| `0` | `ordered` | Not Found / Registered, awaiting carrier scan |
| `10` | `shipped` | In Transit / Normal shipping progress |
| `20` | `exception` | Delivery Exception / Customs hold / Failed attempt |
| `30` | `out_for_delivery` | Out for Delivery / Available for pickup |
| `40` | `delivered` | Delivered / Collected |

The mapping is handled in [`map17TrackStatus()`](file:///home/tomas/Projects/shipping-tracker/src/carrier.ts).

---

## 4. Cold-Start Rehydration (`rehydrateFrom17Track()`)

When deploying to ephemeral hosting (such as free-tier Render instances without persistent disks) where the SQLite database initializes empty:
1. On startup, `syncCarrierStatuses()` detects that the database has 0 packages.
2. It calls [`rehydrateFrom17Track()`](file:///home/tomas/Projects/shipping-tracker/src/carrier.ts) to query the user's 17TRACK account.
3. It parses previously registered tracking numbers, tags, and status history, reconstructing the package catalog into SQLite with `is_misc = 0` and `tracker_registered = 1`.
4. Subsequent email ingestion then seamlessly reconciles new messages with existing tracked shipments.
