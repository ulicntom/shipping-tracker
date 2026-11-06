# Development & Operations

## Prerequisites

Node.js `>= 22.6.0`. TypeScript runs directly via `--experimental-strip-types`. The only npm packages are `typescript` and `@types/node`, used for type-checking.

## Environment variables

Copy `.env.example` to `.env`.

| Variable | Required | Purpose |
|---|:---:|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | yes | Google OAuth client (Gmail read-only) |
| `TOKEN_ENCRYPTION_KEY` | yes | 64 hex chars (`npm run gen-key`); encrypts OAuth tokens at rest |
| `DASHBOARD_PASSWORD` | on any public host | enables a login page (90-day signed session cookie) on everything except `/api/health`; changing it signs every device out. A Basic auth header with the same password (any username) also works, for scripts |
| `GMAIL_REFRESH_TOKEN` | headless hosts | bootstraps Gmail access when the DB has no tokens (`npm run print-token`) |
| `SEVENTEENTRACK_EMAIL`, `SEVENTEENTRACK_PASSWORD` | for live status | 17TRACK consumer account |
| `GEMINI_API_KEY` | yes | Gemini extraction (the only extractor); without it, emails wait unprocessed |
| `GEMINI_MODEL` | optional | default `gemini-3.5-flash` |
| `TRACKER_DB_PATH` | optional | default `./tracker.sqlite` |
| `PORT` | optional | dashboard port (default 3000) |

## Workflows

- **Tests**: `npm test`. All tests use in-memory SQLite and mocked `fetch`; none reach Gmail, Gemini or 17TRACK.
- **Types**: `npm run typecheck`.
- **Local run**: `npm start`, open http://localhost:3000 and click **Connect Gmail** once. The Google OAuth client must allow `http://localhost:3000/oauth2callback` as a redirect URI.
- **One-shot sync**: `npm run sync`.
- **See what extraction would produce**: `npm run extract:month` (Gemini over the last 30 days of unprocessed Gmail, no package writes).
- **Fix a wrong "delivered"**: the dashboard's ↩ Revert button, or `npm run revert <id> [shipped|out_for_delivery|ordered]`.
- **Duplicate rows from older versions**: back up `tracker.sqlite`, then `npm run dedupe`.
- **Inspect the DB**:
  ```bash
  node -e "const { DatabaseSync } = require('node:sqlite'); console.table(new DatabaseSync('tracker.sqlite').prepare('SELECT id, merchant, tracking_number, status, is_misc FROM packages').all())"
  ```

## Render deployment

`render.yaml` defines a free-tier web service: build `npm install && npm run build`, start `npm start`, health check `/api/health`.

- **Set `DASHBOARD_PASSWORD`.** Without it, anyone with the URL can see and delete packages, trigger syncs, and replace the connected Gmail account.
- **The disk is ephemeral.** The SQLite file is lost on every deploy or restart. `GMAIL_REFRESH_TOKEN` restores Gmail access, and `rehydrateFrom17Track()` rebuilds the packages from your 17TRACK account. Misc orders (which aren't in 17TRACK) come back as the 30-day Gmail lookback reprocesses their emails.
- **Free instances sleep when idle.** To keep the 30-minute sync running, point an uptime monitor at `GET /api/health`. `GET /api/sync` no longer exists; syncs are `POST`-only and need the password.

## Installing on Android

The dashboard is a PWA: open the deployed URL in Chrome on the phone, sign in, then tap **⤓ Install app** in the header (or Chrome menu › *Install app*). It launches from the home screen without the browser bar and stays signed in for 90 days (renewed as you use it).

- **HTTPS is required** for installation and the service worker (Render provides it; `localhost` also works for testing).
- **Offline / cold start**: `public/sw.js` keeps the last dashboard. If the server doesn't answer within 4 s (offline, or a sleeping Render instance), that copy is shown with a banner, and the page reloads itself once `/api/health` answers. Actions still need the server.
- **Updating the app**: deploys reach the phone on its own. `sw.js` and `app.js` are revalidated on every load. Bump `VERSION` in `sw.js` when you change the precached file list.
- **Signing out** clears the cached dashboard from the device.

`scripts/shipping-tracker.service` is a systemd unit for running on your own machine or a VPS instead.

## Troubleshooting

- **Dashboard buttons do nothing**: `public/app.js` failed to parse or load. `npm test` checks it with `node:vm`.
- **The installed app shows old data**: the banner means the server didn't answer. If it never clears, check `/api/health` in a browser. For a stuck service worker, use Chrome › Site settings › *Clear & reset*.
- **Gemini 429/503 or timeouts**: nothing to do. Emails in failed batches stay unprocessed and are retried on every sync until Gemini is back. Only an email that Gemini answers *around* (it is left out of a successful response) is given up on, after 3 syncs.
- **Gmail token expired or revoked**: use **Connect Gmail** on the dashboard (locally or on the host), then update `GMAIL_REFRESH_TOKEN` on the host from `npm run print-token`.
- **17TRACK statuses stop updating**: the buyer API is unofficial; see `docs/17TRACK_INTEGRATION.md`.
