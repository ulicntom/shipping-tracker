# Development & Operations Guide

## 1. Prerequisites

- **Node.js:** `>= 22.6.0` (tested on Node 22 and Node 26).
- **TypeScript:** Built-in execution via Node's `--experimental-strip-types` flag. Zero runtime npm dependencies.
- **Git:** Standard git workflow.

---

## 2. Environment Variables

Create a `.env` file in the project root based on `.env.example`:

| Variable | Required | Default | Purpose |
|---|:---:|---|---|
| `GOOGLE_CLIENT_ID` | Yes | — | Google Cloud OAuth2 Client ID |
| `GOOGLE_CLIENT_SECRET` | Yes | — | Google Cloud OAuth2 Client Secret |
| `TOKEN_ENCRYPTION_KEY` | Yes | — | 32-byte hex key for AES-256-GCM token encryption at rest |
| `GMAIL_REFRESH_TOKEN` | Optional | — | Pre-configured refresh token for headless/cloud servers |
| `SEVENTEENTRACK_EMAIL` | Optional | — | 17TRACK account login email |
| `SEVENTEENTRACK_PASSWORD` | Optional | — | 17TRACK account login password |
| `GEMINI_API_KEY` | Optional | — | Google Gemini API key for structured LLM email extraction |
| `EXTRACTION_MODE` | Optional | `''` | Set to `'regex'` to force deterministic regex parser and bypass Gemini (0 RPM consumed) |
| `TRACKER_DB_PATH` | Optional | `./tracker.sqlite` | File path for SQLite database (or `:memory:`) |
| `PORT` | Optional | `3000` | Port for the HTTP server |

---

## 3. Common Workflows

### Running Tests
Execute the native Node.js test runner:
```bash
npm test
```
All tests use in-memory SQLite (`:memory:`) or mocked HTTP servers and do not touch external APIs.

### Verifying TypeScript Types
```bash
npm run typecheck
```

### Building the Project
Transpiles TypeScript to `dist/`:
```bash
npm run build
```

### Starting the Server
Starts the web dashboard and sets up the 30-minute background sync cron:
```bash
npm start
```
Open [http://localhost:3000](http://localhost:3000) to view the tracker.

### Running One-Shot Sync Pipeline
Manually executes a single Gmail ingestion and 17TRACK carrier sync without starting the web server:
```bash
npm run sync
```

### Forcing Offline / Quota-Saver Sync
To run the sync pipeline while guaranteeing zero Gemini API calls:
```bash
EXTRACTION_MODE=regex npm run sync
```

### Reverting Package Status
If a package was mistakenly marked delivered:
```bash
npm run revert <package-id> [shipped|out_for_delivery|ordered]
```
Example:
```bash
npm run revert 1 shipped
```

### Inspecting Local Database In-Place
You can query the SQLite database without installing external tools:
```bash
node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('tracker.sqlite');
console.table(db.prepare('SELECT id, merchant, tracking_number, status, is_misc FROM packages').all());
"
```

---

## 4. Render Deployment

The service is pre-configured for deployment on [Render](https://render.com) via [`render.yaml`](file:///home/tomas/Projects/shipping-tracker/render.yaml).

### Build & Start Settings
- **Runtime:** `Node`
- **Build Command:** `npm install && npm run build`
- **Start Command:** `npm start`
- **Health Check Path:** `/api/health`

### Ephemeral Storage & 17TRACK Rehydration
Render's free tier uses ephemeral disks (the SQLite file resets on redeployment). The tracker automatically handles this:
1. `GMAIL_REFRESH_TOKEN` environment variable provides permanent headless Gmail access.
2. On cold start, [`rehydrateFrom17Track()`](file:///home/tomas/Projects/shipping-tracker/src/carrier.ts) restores all previously registered packages, remarks, and statuses from your 17TRACK account back into SQLite.
3. Gmail ingestion resumes processing without losing historical tracking records.

---

## 5. Troubleshooting

### Browser Buttons Not Responding
- Verify that client-side scripts are free of unescaped line breaks. Run `npm test` to trigger the automated `node:vm` script parser test.

### Gemini API 503 or Rate Limits (429)
- If you hit Gemini RPM limits during redeployments or email processing, set `EXTRACTION_MODE=regex` in Render environment variables. This switches extraction entirely to deterministic regex rules with zero API calls.

### Gmail Refresh Token Expired or Invalid
- Run the local authorization flow to obtain a fresh token:
  ```bash
  npm run auth
  ```
- Or click **Connect Gmail** in the web dashboard header.
- Export the fresh token with `npm run print-token` and update `GMAIL_REFRESH_TOKEN` in your environment.
