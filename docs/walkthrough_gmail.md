# Walkthrough: `src/gmail.ts`

File path: [`src/gmail.ts`](file:///home/tomas/Projects/shipping-tracker/src/gmail.ts)

This file contains the OAuth2 token lifecycle management, recursive MIME body extraction, HTML sanitization, and Gmail search ingestion.

---

### Lines 1–8: Imports
```typescript
import type {
  GmailListResponse,
  GmailMessagePart,
  GmailMessageResponse,
  OAuthTokens,
  ParsedEmail,
} from './types.ts';
import { getTokens, isEmailProcessed, markEmailProcessed, saveTokens } from './db.ts';
```
- **Lines 1–8**: Imports domain types and SQLite prepared statement helpers.

---

### Lines 14–63: `getValidAccessToken`
```typescript
14: export async function getValidAccessToken(
15:   clientId: string,
16:   clientSecret: string
17: ): Promise<string> {
18:   const tokens = getTokens();
19:   if (!tokens) {
20:     throw new Error('No OAuth tokens found in database. Initial authorization required.');
21:   }
```
- **Lines 14–21**: Loads tokens from SQLite. Throws an explicit error if the database has not been initialized with credentials.

```typescript
23:   // If Date.now() < tokens.expiresAtMs - 60000, return tokens.accessToken
24:   if (Date.now() < tokens.expiresAtMs - 60000) {
25:     return tokens.accessToken;
26:   }
```
- **Lines 23–26**: Compares current time with `expiresAtMs - 60000`. If more than 60 seconds remain before expiration, reuses the active cached token with zero HTTP overhead.

```typescript
28:   // Otherwise POST to https://oauth2.googleapis.com/token
29:   const response = await fetch('https://oauth2.googleapis.com/token', {
30:     method: 'POST',
31:     headers: {
32:       'Content-Type': 'application/x-www-form-urlencoded',
33:     },
34:     body: new URLSearchParams({
35:       grant_type: 'refresh_token',
36:       client_id: clientId,
37:       client_secret: clientSecret,
38:       refresh_token: tokens.refreshToken,
39:     }).toString(),
40:   });
```
- **Lines 28–40**: Refreshes expired token using native `fetch` with `grant_type=refresh_token`.

```typescript
42:   if (!response.ok) {
43:     const errorBody = await response.text();
44:     throw new Error(
45:       `Failed to refresh Google OAuth access token (${response.status} ${response.statusText}): ${errorBody}`
46:     );
47:   }
48: 
49:   const data = (await response.json()) as {
50:     access_token: string;
51:     expires_in: number;
52:     refresh_token?: string;
53:   };
54: 
55:   const newTokens: OAuthTokens = {
56:     accessToken: data.access_token,
57:     refreshToken: data.refresh_token || tokens.refreshToken,
58:     expiresAtMs: Date.now() + data.expires_in * 1000,
59:   };
60: 
61:   saveTokens(newTokens);
62:   return newTokens.accessToken;
```
- **Lines 42–63**: Calculates new expiration timestamp (`Date.now() + expires_in * 1000`), preserves the refresh token, updates SQLite via `saveTokens()`, and returns the new access token.

---

### Lines 68–102: Recursive MIME Traversal (`extractMimeBodies`)
```typescript
68: export function extractMimeBodies(part?: GmailMessagePart): { plain: string[]; html: string[] } {
69:   const result: { plain: string[]; html: string[] } = { plain: [], html: [] };
70: 
71:   if (!part) {
72:     return result;
73:   }
74: 
75:   function traverse(current: GmailMessagePart) {
76:     const mimeType = current.mimeType?.toLowerCase();
77:     if (mimeType === 'text/plain' && current.body?.data) {
78:       try {
79:         const decoded = Buffer.from(current.body.data, 'base64url').toString('utf-8');
80:         result.plain.push(decoded);
81:       } catch {
82:       }
83:     } else if (mimeType === 'text/html' && current.body?.data) {
84:       try {
85:         const decoded = Buffer.from(current.body.data, 'base64url').toString('utf-8');
86:         result.html.push(decoded);
87:       } catch {
88:       }
89:     }
90: 
91:     if (Array.isArray(current.parts)) {
92:       for (const subPart of current.parts) {
93:         traverse(subPart);
94:       }
95:     }
96:   }
97: 
98:   traverse(part);
99:   return result;
100: }
```
- **Lines 68–102**: Recursively walks nested MIME parts:
  - Detects `text/plain` and `text/html`.
  - Decodes base64url data to UTF-8 using native `Buffer.from(data, 'base64url').toString('utf-8')`.
  - Recursively calls `traverse()` on any `current.parts` children.

---

### Lines 108–139: HTML Cleaner (`cleanHtml`)
```typescript
108: export function cleanHtml(html: string): string {
109:   // 1. Remove <style>, <script>, <head>, and <svg> blocks
110:   let text = html.replace(/<(style|script|head|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
111:   text = text.replace(/<(style|script|head|svg)\b[^>]*\/>/gi, '');
112: 
113:   // 2. Convert <br> and </p> to newlines
114:   text = text.replace(/<br\s*\/?>/gi, '\n');
115:   text = text.replace(/<\/p\s*>/gi, '\n');
116: 
117:   // 3. Strip remaining HTML tags
118:   text = text.replace(/<[^>]+>/g, '');
119: 
120:   // Decode common HTML entities
121:   text = text
122:     .replace(/&nbsp;/gi, ' ')
123:     .replace(/&amp;/gi, '&')
124:     .replace(/&lt;/gi, '<')
125:     .replace(/&gt;/gi, '>')
126:     .replace(/&quot;/gi, '"')
127:     .replace(/&#39;/gi, "'")
128:     .replace(/&apos;/gi, "'");
129: 
130:   // 4. Collapse multiple spaces/newlines
131:   text = text
132:     .split('\n')
133:     .map((line) => line.replace(/[^\S\r\n]+/g, ' ').trim())
134:     .filter((line) => line.length > 0)
135:     .join('\n');
136: 
137:   // 5. Slice the final string to 4,000 characters
138:   return text.slice(0, 4000);
139: }
```
- **Lines 108–139**: Sanitizes raw HTML email content into clean text:
  1. Strips CSS, scripts, `<head>`, and `<svg>` blocks and their inner contents.
  2. Converts `<br>` and `</p>` to newlines to preserve message structure.
  3. Strips all other HTML tags `<...>`.
  4. Decodes HTML entities (`&amp;`, `&quot;`, `&lt;`, `&gt;`, `&nbsp;`, `&#39;`).
  5. Collapses redundant spaces and blank lines.
  6. Caps maximum length at 4,000 characters.

---

### Lines 145–230: Ingestion Pipeline (`fetchUnreadShippingEmails`)
```typescript
145: export async function fetchUnreadShippingEmails(
146:   accessToken: string,
147:   afterEpochSeconds: number,
148:   options?: { autoMark?: boolean }
149: ): Promise<ParsedEmail[]> {
150:   const query = `after:${afterEpochSeconds} (shipped OR tracking OR dispatched OR parcel OR delivery)`;
151:   const listUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
152:   listUrl.searchParams.set('q', query);
...
171:   const unprocessed = messages.filter((msg) => !isEmailProcessed(msg.id));
```
- **Lines 145–171**: Queries Gmail API with keyword search and filters returned message IDs against SQLite `isEmailProcessed()`.

```typescript
174:   for (const item of unprocessed) {
175:     const detailUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=full`;
176:     const detailResponse = await fetch(detailUrl, { ... });
...
191:     const headers = msg.payload?.headers || [];
192:     const getHeader = (name: string): string =>
193:       headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
194:     const subject = getHeader('Subject');
195:     const sender = getHeader('From');
...
200:     const receivedAtIso = new Date(Number(msg.internalDate)).toISOString();
...
207:     let cleanBody = '';
208:     if (plainText.length >= 100) {
209:       cleanBody = plainText;
210:     } else {
211:       const htmlText = html.join('\n');
212:       cleanBody = cleanHtml(htmlText);
213:     }
...
220:     parsedEmails.push({
221:       gmailMessageId: msg.id,
222:       threadId: msg.threadId,
223:       subject,
224:       sender,
225:       receivedAtIso,
226:       cleanBody,
227:     });
228:   }
229:   return parsedEmails;
```
- **Lines 174–230**:
  - Fetches message details (`?format=full`).
  - Matches `Subject` and `From` case-insensitively.
  - Converts `internalDate` into ISO 8601 string.
  - Prefers `text/plain` if >= 100 characters; otherwise sanitizes `text/html`.
  - Optionally auto-marks in SQLite and returns `ParsedEmail[]`.
