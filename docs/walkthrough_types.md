# Walkthrough: `src/types.ts`

File path: [`src/types.ts`](file:///home/tomas/Projects/shipping-tracker/src/types.ts)

This file defines the TypeScript interfaces for raw Gmail REST API payloads and internal domain models.

---

### Lines 1–4: `GmailHeader`
```typescript
export interface GmailHeader {
  name: string;
  value: string;
}
```
- **Line 1**: Exports the interface representing an HTTP/MIME header item.
- **Line 2**: `name`: The header key (e.g., `'Subject'`, `'From'`, `'Date'`).
- **Line 3**: `value`: The header string contents (e.g., `'Your package has shipped'`).

---

### Lines 6–16: `GmailMessagePart`
```typescript
export interface GmailMessagePart {
  partId?: string;
  mimeType: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: {
    size: number;
    data?: string;
  };
  parts?: GmailMessagePart[];
}
```
- **Line 6**: Exports the interface representing a recursive node in Gmail's MIME structure.
- **Line 7**: `partId?`: Optional identifier assigned by Gmail to individual parts in a multipart hierarchy.
- **Line 8**: `mimeType`: String MIME format identifier (`'text/plain'`, `'text/html'`, `'multipart/alternative'`, `'multipart/mixed'`).
- **Line 9**: `filename?`: Populated if this part represents an email attachment.
- **Line 10**: `headers?`: Optional headers specific to this MIME sub-part (e.g. `Content-Type`, `Content-Transfer-Encoding`).
- **Lines 11–14**: `body?`: Contains part metadata (`size`) and base64url-encoded content string (`data`). Only populated on leaf parts.
- **Line 15**: `parts?`: Array of recursive children (`GmailMessagePart[]`). Multiparts nest their plain text, HTML, and attachments here.

---

### Lines 18–23: `GmailMessageResponse`
```typescript
export interface GmailMessageResponse {
  id: string;
  threadId: string;
  internalDate: string;
  payload: GmailMessagePart;
}
```
- **Line 18**: Exports the interface representing the full message object returned from `GET /messages/{id}?format=full`.
- **Line 19**: `id`: Unique Gmail message ID.
- **Line 20**: `threadId`: Conversation thread identifier.
- **Line 21**: `internalDate`: Millisecond Unix epoch timestamp string recorded when Google received the message.
- **Line 22**: `payload`: The root MIME tree containing all email headers and body parts.

---

### Lines 25–28: `GmailListResponse`
```typescript
export interface GmailListResponse {
  messages?: Array<{ id: string; threadId: string }>;
  nextPageToken?: string;
}
```
- **Line 25**: Exports the list response from `GET /messages?q=...`.
- **Line 26**: `messages?`: Array of stub objects containing only `id` and `threadId`.
- **Line 27**: `nextPageToken?`: Cursor token if results exceed maximum page size.

---

### Lines 30–37: `ParsedEmail`
```typescript
export interface ParsedEmail {
  gmailMessageId: string;
  threadId: string;
  subject: string;
  sender: string;
  receivedAtIso: string;
  cleanBody: string;
}
```
- **Line 30**: Exports the core domain model consumed by downstream parcel extraction.
- **Line 31**: `gmailMessageId`: Unique message ID for database foreign keys and duplicate checks.
- **Line 32**: `threadId`: Thread ID to group related tracking updates.
- **Line 33**: `subject`: Extracted `Subject` header string.
- **Line 34**: `sender`: Extracted `From` header string.
- **Line 35**: `receivedAtIso`: Standard ISO 8601 date string parsed from `internalDate`.
- **Line 36**: `cleanBody`: Decoded, stripped, and bounded email text content.

---

### Lines 39–43: `OAuthTokens`
```typescript
export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
}
```
- **Line 39**: Exports in-memory representation of user credentials.
- **Line 40**: `accessToken`: Short-lived token passed in HTTP `Authorization: Bearer <token>`.
- **Line 41**: `refreshToken`: Long-lived token used to acquire fresh access tokens.
- **Line 42**: `expiresAtMs`: Millisecond timestamp when the access token expires.
