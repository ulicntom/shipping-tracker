# Shipping Tracker

A self-hosted package tracker. It reads shipping emails from Gmail, extracts tracking numbers with Gemini, gets live status from 17TRACK, and shows everything on a small web dashboard.

<!-- TODO: one or two sentences on why you built it -->

Built with Node.js and TypeScript, using SQLite for storage, and deployed on Render.

## Running it

```bash
cp .env.example .env   # fill in the credentials
npm install
npm start              # http://localhost:3000
npm test
```

Run with Docker: `docker compose up -d`, with `GMAIL_REFRESH_TOKEN` in `.env` (get it with `npm run print-token`).

More detail is in [docs/](docs).

## License

[MIT](LICENSE)
