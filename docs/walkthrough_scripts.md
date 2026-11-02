# Walkthrough: Scripts

Files covered:
- [`scripts/auth.ts`](file:///home/tomas/Projects/shipping-tracker/scripts/auth.ts)
- [`scripts/fetch-emails.ts`](file:///home/tomas/Projects/shipping-tracker/scripts/fetch-emails.ts)

---

## Part 1: [`scripts/auth.ts`](file:///home/tomas/Projects/shipping-tracker/scripts/auth.ts)

This script automates the one-time Google OAuth2 login flow using Node's native `node:http` module.

### Lines 1–16: Setup & Credentials Check
```typescript
1: import http from 'node:http';
2: import { saveTokens, initDb } from '../src/db.ts';
3: 
4: const clientId = process.env.GOOGLE_CLIENT_ID;
5: const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
6: const port = 3000;
7: const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
8: 
9: if (!clientId || !clientSecret) {
10:   console.error('Error: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in your .env file.');
11:   process.exit(1);
12: }
13: 
14: initDb();
```
- **Lines 1–16**: Configures the local loopback callback server on `http://127.0.0.1:3000`, validates `.env` variables, and initializes `tracker.sqlite`.

---

### Lines 18–24: OAuth Authorization URL
```typescript
18: const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
19: authUrl.searchParams.set('client_id', clientId);
20: authUrl.searchParams.set('redirect_uri', redirectUri);
21: authUrl.searchParams.set('response_type', 'code');
22: authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.readonly');
23: authUrl.searchParams.set('access_type', 'offline');
24: authUrl.searchParams.set('prompt', 'consent');
```
- **Lines 18–24**: Builds Google's authorization URL:
  - `scope=.../gmail.readonly`: Read-only access to emails.
  - `access_type=offline`: Instructs Google to issue a long-lived `refresh_token`.
  - `prompt=consent`: Forces the consent dialog so Google re-issues a `refresh_token` even if previously authorized.

---

### Lines 26–108: HTTP Callback Server & Token Exchange
```typescript
26: const server = http.createServer(async (req, res) => {
27:   const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);
28: 
29:   if (reqUrl.pathname === '/oauth2callback') {
30:     const code = reqUrl.searchParams.get('code');
...
49:     const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
50:       method: 'POST',
51:       headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
52:       body: new URLSearchParams({
53:         code,
54:         client_id: clientId,
55:         client_secret: clientSecret,
56:         redirect_uri: redirectUri,
57:         grant_type: 'authorization_code',
58:       }).toString(),
59:     });
...
78:     saveTokens({
79:       accessToken: data.access_token,
80:       refreshToken: data.refresh_token || '',
81:       expiresAtMs: Date.now() + data.expires_in * 1000,
82:     });
...
86:     server.close();
87:     process.exit(0);
```
- **Lines 26–108**: Listens for the browser callback at `/oauth2callback`, exchanges the authorization code for tokens, encrypts and stores them in `tracker.sqlite` via `saveTokens()`, serves a success page to the browser, and closes the server.

---

## Part 2: [`scripts/fetch-emails.ts`](file:///home/tomas/Projects/shipping-tracker/scripts/fetch-emails.ts)

### Lines 1–22: Token Retrieval & Range Calculation
```typescript
1: import { getValidAccessToken, fetchUnreadShippingEmails } from '../src/gmail.ts';
2: import { getDb } from '../src/db.ts';
3: 
4: const clientId = process.env.GOOGLE_CLIENT_ID;
5: const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
...
13:   const token = await getValidAccessToken(clientId, clientSecret);
...
17:   // Search emails from the last month (30 days by default, or customizable via CLI argument)
18:   const days = Number(process.argv[2]) || 30;
19:   const oneMonthAgo = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;
20:   console.log(`Querying Gmail for shipping emails from the last ${days} days...`);
21: 
22:   const emails = await fetchUnreadShippingEmails(token, oneMonthAgo);
```
- **Lines 1–22**: Calls `getValidAccessToken()` to obtain an active token (refreshing automatically if expired), calculates the Unix epoch timestamp for 30 days ago (or a custom number of days via CLI argument), and calls `fetchUnreadShippingEmails()`.

---

### Lines 24–43: Output & SQLite Stats
```typescript
24:   for (let i = 0; i < emails.length; i++) {
25:     const email = emails[i];
26:     console.log(`----------------------------------------`);
27:     console.log(`[${i + 1}] ID: ${email.gmailMessageId}`);
28:     console.log(`    Date:    ${email.receivedAtIso}`);
29:     console.log(`    From:    ${email.sender}`);
30:     console.log(`    Subject: ${email.subject}`);
31:     console.log(`    Preview: ${email.cleanBody.slice(0, 200).replace(/\n/g, ' ')}...`);
32:   }
33: 
34:   const db = getDb();
35:   const processedCount = db.prepare('SELECT COUNT(*) as count FROM processed_emails').get() as { count: number };
36:   console.log(`Total emails currently tracked in processed_emails: ${processedCount.count}`);
```
- **Lines 24–43**: Iterates over parsed emails, formats a clean summary for each, and logs the total count of emails tracked in `tracker.sqlite`.
