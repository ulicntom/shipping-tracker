# Shipping Tracker

A self-hosted package tracker. It reads shipping emails from Gmail, uses Gemini to pull out orders and tracking numbers, keeps them in SQLite, fetches live carrier status from 17TRACK, and shows it all on a dashboard that can be installed as a PWA.

<!-- TODO: one or two sentences on why you built it -->

## Features

- **Gmail ingestion** over OAuth (read-only scope); tokens are encrypted at rest with AES-256-GCM
- **LLM extraction** with Gemini's structured JSON output. Emails are processed in batches, with rate-limit-aware pacing and retries. Failed emails are retried on later syncs and never silently dropped
- **One row per parcel**: confirmation, shipping and courier emails for the same order are merged, even when the tracking code changes during handover
- **Live status** from 17TRACK: new codes are registered automatically, and delivered parcels are archived
- **Dashboard**: server-rendered HTML with a password login, a manual "same parcel as…" link, and an undo for wrong "delivered" statuses
- **Deploys** to Render's free tier (`render.yaml`); the server syncs on startup and every 30 minutes

## How it works

```mermaid
flowchart LR
    G[Gmail] --> X[Gemini extraction]
    X --> C[Consolidate shipments]
    C --> R[Reconcile with existing packages]
    R --> DB[(SQLite)]
    DB <--> T[17TRACK sync]
    DB --> UI[Dashboard]
```

The details, including the reconciliation rules and the schema, are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Tech

- **Node.js 22**, running TypeScript directly via `--experimental-strip-types`; no build step
- **No runtime npm dependencies**: `node:sqlite`, `node:http`, `node:crypto` and `fetch` only. `typescript` and `@types/node` are used for type-checking
- **Tests**: 146 tests on `node:test`, run against in-memory SQLite and mocked HTTP, so they never touch Gmail, Gemini or 17TRACK

## Running it

```bash
cp .env.example .env     # fill in Google OAuth, Gemini and 17TRACK credentials
npm run gen-key          # paste the output into TOKEN_ENCRYPTION_KEY
npm install
npm start                # http://localhost:3000 → "Connect Gmail"
```

```bash
npm test                 # unit + integration tests
npm run typecheck
```

Environment variables, deployment and troubleshooting are covered in [docs/DEVELOPMENT_AND_OPERATIONS.md](docs/DEVELOPMENT_AND_OPERATIONS.md). The 17TRACK integration notes are in [docs/17TRACK_INTEGRATION.md](docs/17TRACK_INTEGRATION.md).

## License

[MIT](LICENSE)
