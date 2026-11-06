# 17TRACK Integration

The tracker uses a free **17TRACK consumer account** through the API behind the buyer web app at buyer.17track.net. This API is **unofficial and undocumented**: it is what the web app itself calls, so it can change without notice. All of its parsing lives in `parseTrackItem()` and `listTracks()` in `src/carrier.ts`; that is where to look when sync breaks.

Configuration: `SEVENTEENTRACK_EMAIL` and `SEVENTEENTRACK_PASSWORD`. Without them, carrier sync is skipped and packages keep their email-derived status.

## Login

`POST https://user.17track.net/user-api/v1/sign-in-by-password` with `{ account, password, source: 0 }`. The password is RSA-encrypted (PKCS#1 v1.5) with the 17TRACK public key embedded in `carrier.ts`. The `Set-Cookie` session is cached in memory for 12 hours, and a `csrf_token` cookie, if present, is sent back as `X-CSRF-Token`.

## Calls

All calls are `POST https://buyer.17track.net/orderapi/call` with body `{ version: '1.0', method, param, sourcetype: 0 }`. The response is `{ Code, Message, Json }`, where `Json` may itself be a JSON string.

| Method | Param | Used for |
|---|---|---|
| `GetTrackInfoList` | `{ IsArchived, Page, PerPage: 50 }` | list the account; pages are followed until one returns fewer than 50 items (max 20 pages) |
| `AddTrackNo` | `{ TrackNos: [num] }` | register a number. `Code` 0 means added; `-11010101` means already present. Any other code means 17TRACK can't track it, and the package moves to Misc |
| `SetTrackRemark` | `{ TrackInfoId, Remark }` | `[Merchant] Item {order}` label (max 200 chars), see Remarks below |
| `SetTrackArchived` | `{ TrackInfoIds: [id] }` | archive delivered items, keeping the free account under its active-slot limit |

Fields read from list items:

| Field | Meaning |
|---|---|
| `FTrackInfoId`, `FTrackNo`, `FRemark` | account item ID, tracking number, our `[Merchant] Item {order}` label |
| `FCompleteUpdate` | **UTC.** When 17TRACK last finished querying the carrier ("Tracked" in their web app). Stored as `carrier_checked_at_iso` and shown in the dashboard's **Last checked** column: it is the real freshness of everything else in the item |
| `FCreateTime` | **UTC.** When the code was added to the account (the 3-day invalid grace period counts from here) |
| `FPackageState` | status code (table below); absent while 17TRACK is still searching |
| `FTrackStateType` | `0` invalid (17TRACK can't track it; carrier not detected, candidates in `FFirstCarrierOptions`), `2` tracked, `3` timed out |
| `FFirstCarrier`, `FSecondCarrier` | numeric carrier codes (origin and last-mile, `0` = none), named via `CARRIER_NAMES` in `carrier.ts` |
| `FLastEvent` | JSON string `{ z: text, a: local time without zone, c/d: location, dd: { d, t, tz } }`, or `""` when there is no event. The time comes from `dd` when it has an offset. **`dd.tz` is sometimes `null`** (seen on PostNL) and `a` never has a zone, so for those events 17TRACK gives us no offset at all and the wall clock is read as `DISPLAY_TZ` — a guess, but one that does not depend on which machine ran the sync |

The list gives only the latest event; the full checkpoint history isn't available through this API (the 17TRACK web app links to t.17track.net for it). `FCheckpoints` is still parsed in case it appears, but it has not been seen in real responses. Carrier names are not in the response: the full code list is at `res.17track.net/asset/carrier/info/carrier.en.js`, and `CARRIER_NAMES` holds the codes we see. Unknown codes leave the package's carrier unchanged.

Other read-only methods the web app uses: `GetIndexData { IsArchived }` (slot quota `utn: { cnum: limit, unum: used, inum: invalid, anum: archived }`, plus counts per state), `GetTrackInfoById { isa, tids: [...] }` (**a read, not a refresh** — it returns the stored snapshot for specific items; the web app's Refresh button just polls it every 5 s, it does not make 17TRACK re-query the carrier). `GetTrackInfoList` returns `pageInfo.TotalCount` and also accepts `Item` (search), `ct`/`ut` (date ranges) and `ob` (sort).

## Status mapping (`map17TrackStatus`)

Labels come from 17TRACK's own enum (`res.17track.net/i18n/merge-i18n/enum/enum.en.js`).

| `FPackageState` | 17TRACK label | Status |
|---|---|---|
| 0 | Not found | `shipped` |
| 10 | In transit | `shipped` |
| 20 | Expired | `exception` |
| 30 | Pick up (out for delivery / at local facility) | `out_for_delivery` |
| 35 | Undelivered (failed delivery attempt) | `exception` |
| 40 | Delivered | `delivered` |
| 50 | Alert | `exception` |
| `FTrackStateType` 3, not delivered | timed out | `exception` |
| item in the archived list | — | `delivered` |

Archived means delivered because this app only archives packages it already considers delivered: sync archives items 17TRACK reports as delivered, and import archives packages that are delivered in SQLite. So an archived item counts as delivered even when 17TRACK never tracked it.

## Flows

- **Every sync** (`syncCarrierStatuses`):
  1. register the active tracked packages that aren't in the account yet;
  2. for every listed item (`trackState`): an **invalid** one whose number is a package's primary tracking number moves that package to Misc, but only after a **3-day grace period** from when it was added (`FCreateTime`), because 17TRACK can list a brand-new number as not found until the carrier's first scan. A Misc order whose code becomes trackable moves **back to Active**. Otherwise, one that is still **searching** gets no update, so the package keeps its status; every other item gets its status, event and carrier applied;
  3. archive the delivered ones.

  A listed number that is an **alternate code** of a package (an earlier code after a handover) never updates it. Instead it gets the remark `[Merchant] Item {order} [moved to <main code>]` and is archived.

  A **linked code** ("Same parcel as…") is the other kind of second code: it keeps being tracked and updates only its own row, never the package's status. Its remark is `[Merchant] Item [part of <main code>]`, with no order ID, and it is archived once the package is delivered. It never moves to Misc.

  **Remarks** stay in sync. A newly registered code gets its remark straight away, and any listed main code whose remark differs is rewritten, so the database is the source and hand edits in the 17TRACK app get overwritten. The archived list is read every sync as well (one extra paginated call): archived alternates get the `[moved to X]` label, and archived codes of delivered or Misc packages get their current remark, so a Misc order you later mark delivered loses its `[misc]` tag.

  **Codes that need no more tracking are archived**, which frees active slots. This covers the main code of a package that is delivered in the DB (including "Not found" / `FTrackStateType` 0 codes, which never report delivered themselves) and the code of a Misc order once 17TRACK has listed it as invalid for 3 days. A Misc order's remark gets a `[misc]` tag first, so a cold start restores it as a Misc order rather than as a delivered package. Numbers that aren't in the DB are never touched. This pass runs whenever any package has a tracking number, even if nothing is in transit.
- **Dashboard "17TRACK Sync" / `npm run import:17track`** (`importDbPackagesTo17Track`): registers every tracked package, delivered ones included, sets remarks, and archives delivered ones.
- **Cold start** (`rehydrateFrom17Track`): on an empty database (e.g. a Render free-tier redeploy), rebuilds packages from the active and archived lists, reading merchant and items back from the remarks. Active items that are invalid come back as Misc orders. Items whose remark ends in `[moved to X]` are re-attached to package X as alternate codes instead of becoming packages of their own. Items tagged `[part of X]` are restored as rows and linked under package X again. Archived items tagged `[misc]` come back as Misc orders (`ordered`).

## Remarks

The remark ("memo" in the 17TRACK app) is the only per-code storage outside the database, so it carries what a cold start needs to rebuild a package:

```
[Merchant] Item summary {order-id} [tag]
```

- **Every part is optional.** The order ID is what lets a restored code match its order's emails, and lets the rebuild merge codes of the same order into one package.
- **Tags:** `[moved to X]` marks an earlier code of package X, `[part of X]` marks a code linked to package X that is still tracked, and `[misc]` marks a Manual order, which is restored as Manual rather than as a shipment. It is written both on an **archived** Misc order (so it does not come back as delivered) and on a still-**active** code the user moved to Manual by hand (so the restore does not treat a trackable parcel as a shipment). A package with no details at all gets just `[misc]`.
- **Brackets in a merchant name** become `( )`, and braces are removed from order IDs, because they're the remark's own delimiters. A `#` in an item name is kept as text.
- **Older remarks** without an order ID (`[Merchant] Item`) and old `[Merchant] Order #123` labels still parse.
- **Restored codes with no order ID** (e.g. ones archived before this format) can be linked by hand with the dashboard's **Set order #** button, which merges them into the order's package.


## Freshness: when 17TRACK's data actually changes

There is **no way to make 17TRACK re-query a carrier** through this API. The buyer OrderApi has no
re-track method; the web app's Refresh button is a read (`GetTrackInfoById`). `SetTrackActivate`
exists but only applies to `FTrackStateType` 3 ("not updated for a long time") rows and spends the
account's daily quota (free tier: 40/day, consumed by `AddTrackNo` and `SetTrackActivate`).

17TRACK re-queries carriers on **its own schedule**, which a 16-hour read-only poll measured at
roughly **every 4 hours** per code, staggered between codes. Our own API reads do **not** trigger a
re-query: `FCompleteUpdate` moved between polls, never at the moment of one.

Two consequences:

- The dashboard can never be fresher than `FCompleteUpdate`. A sync that writes nothing is the
  normal case, not a failure, and pressing "Sync Now" cannot pull in an event the carrier has not
  yet given 17TRACK.
- A re-query is **not** an update. `FCompleteUpdate` advancing while `FLastEvent` stays put means
  17TRACK asked and the carrier had nothing new. This is why `carrier_checked_at_iso` is excluded
  from the change detection in `applyCarrierUpdate`.
