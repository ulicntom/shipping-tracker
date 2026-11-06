import type {
  GmailListResponse,
  GmailMessagePart,
  GmailMessageResponse,
  OAuthTokens,
  ParsedEmail,
} from './types.ts';
import { getTokens, isEmailProcessed, saveTokens } from './db.ts';
import { isValidTrackingNumber, isValidOrderId } from './rules.ts';

/**
 * Validates and retrieves an active OAuth2 access token.
 * Refreshes the token against Google OAuth endpoint if expired or within 60s of expiring.
 */
export async function getValidAccessToken(
  clientId: string,
  clientSecret: string
): Promise<string> {
  const tokens = getTokens();
  const refreshToken = tokens?.refreshToken || process.env.GMAIL_REFRESH_TOKEN;

  if (!tokens && !refreshToken) {
    throw new Error('No OAuth tokens found in database. Initial authorization required.');
  }

  if (tokens && Date.now() < tokens.expiresAtMs - 60000) {
    return tokens.accessToken;
  }

  if (!refreshToken) {
    throw new Error('No refresh token available to refresh Google OAuth access token.');
  }

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(
      `Failed to refresh Google OAuth access token (${response.status} ${response.statusText}): ${errorBody}`
    );
  }

  const data = (await response.json()) as {
    access_token: string;
    expires_in: number;
    refresh_token?: string;
  };

  const newTokens: OAuthTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAtMs: Date.now() + data.expires_in * 1000,
  };

  saveTokens(newTokens);
  return newTokens.accessToken;
}

const BODY_KINDS: Record<string, 'plain' | 'html'> = { 'text/plain': 'plain', 'text/html': 'html' };

/** Decoded text/plain and text/html bodies of a Gmail payload, at any nesting depth. */
export function extractMimeBodies(part?: GmailMessagePart): { plain: string[]; html: string[] } {
  const result = { plain: [] as string[], html: [] as string[] };
  const visit = (p: GmailMessagePart) => {
    const kind = BODY_KINDS[p.mimeType?.toLowerCase() ?? ''];
    if (kind && p.body?.data) result[kind].push(Buffer.from(p.body.data, 'base64url').toString('utf-8'));
    p.parts?.forEach(visit);
  };
  if (part) visit(part);
  return result;
}

export interface UrlIdentifierPair {
  orderId?: string;
  trackingNumber?: string;
}

/**
 * Order IDs and tracking numbers found in link URLs (e.g. AliExpress, Arvato/Uniqlo), plus how
 * they pair up link by link.
 */
export function extractUrlIdentifiers(html: string): {
  orderIds: string[];
  trackingNumbers: string[];
  pairs: UrlIdentifierPair[];
} {
  const orderIds = new Set<string>();
  const trackingNumbers = new Set<string>();
  const pairs: UrlIdentifierPair[] = [];

  /** One link's IDs; a "tracking number" equal to the order ID is the order ID. */
  const record = (rawOrderId?: string, rawTracking?: string) => {
    const orderId = isValidOrderId(rawOrderId) ? rawOrderId : undefined;
    const trackingNumber = isValidTrackingNumber(rawTracking) && rawTracking !== orderId ? rawTracking : undefined;
    if (!orderId && !trackingNumber) return;
    if (orderId) orderIds.add(orderId);
    if (trackingNumber) trackingNumbers.add(trackingNumber);
    if (!pairs.some((p) => p.orderId === orderId && p.trackingNumber === trackingNumber)) pairs.push({ orderId, trackingNumber });
  };

  // Query parameters in links (e.g. tradeOrderId=...&trackingNumber=...)
  for (const [, url] of html.matchAll(/href="([^"]+)"/gi)) {
    record(
      url.match(/(?:tradeOrderId|o_ids|order_id|orderId|order_number)=([a-zA-Z0-9_-]{5,35})/i)?.[1],
      url.match(/(?:trackingNumber|parcelNumbers|piececode|tracking_number|trackingNo|trackNumber)=([a-zA-Z0-9]{6,35})/i)?.[1]
    );
  }

  // Base64-encoded tracking redirects (e.g. Arvato / Uniqlo)
  for (const [, encoded] of html.matchAll(/email-link-tracking\/([a-zA-Z0-9+/=]{20,})/gi)) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
    record(
      decoded.match(/(?:orderid|order_id)=([a-zA-Z0-9_-]{5,35})/i)?.[1],
      decoded.match(/(?:tracking|parcelNumbers|piececode)=([a-zA-Z0-9]{6,35})/i)?.[1]
    );
  }

  return { orderIds: [...orderIds], trackingNumbers: [...trackingNumbers], pairs };
}

/** Max characters of email text sent to the extractor (the link-data block is added on top). */
export const MAX_EMAIL_TEXT_CHARS = 8000;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™', euro: '€',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„',
  bull: '•', middot: '·', times: '×', deg: '°', pound: '£', yen: '¥', cent: '¢', sect: '§',
  para: '¶', plusmn: '±', frac12: '½', ensp: ' ', emsp: ' ', thinsp: ' ',
  zwnj: '\u200C', zwj: '\u200D', shy: '\u00AD', lrm: '\u200E', rlm: '\u200F',
};

/** Decodes numeric (&#123; &#x1F;) and common named HTML entities; unknown names are left as-is. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Removes zero-width / invisible characters (e.g. the &zwnj; padding in AliExpress and Česká pošta emails). */
export function stripInvisible(text: string): string {
  return text.replace(/[\u200B-\u200F\u2060\uFEFF\u00AD\u034F]/g, '');
}

/**
 * Strips HTML tags, removes script/style/head/svg blocks, converts <br> and </p> to newlines,
 * decodes entities, drops zero-width characters, collapses whitespace, cuts the text to
 * MAX_EMAIL_TEXT_CHARS, then appends order IDs and tracking codes found in links.
 */
export function cleanHtml(html: string): string {
  // Extract identifiers from URLs before stripping tags
  const { orderIds, trackingNumbers, pairs } = extractUrlIdentifiers(html);

  // 1. Remove <style>, <script>, <head>, and <svg> blocks
  let text = html.replace(/<(style|script|head|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  text = text.replace(/<(style|script|head|svg)\b[^>]*\/>/gi, '');

  // 2. Convert <br> and </p> to newlines
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p\s*>/gi, '\n');

  // 3. Strip remaining HTML tags
  text = text.replace(/<[^>]+>/g, '');

  text = stripInvisible(decodeEntities(text));

  // 4. Collapse multiple spaces/newlines
  text = text
    .split('\n')
    .map((line) => line.replace(/[^\S\r\n]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .slice(0, MAX_EMAIL_TEXT_CHARS);

  // Link identifiers are appended after the cut, so link-only codes always reach the extractor
  if (pairs.length > 1) {
    const lines = pairs.map((p, idx) => {
      const parts: string[] = [];
      if (p.orderId) parts.push(`Order ID: ${p.orderId}`);
      if (p.trackingNumber) parts.push(`Tracking: ${p.trackingNumber}`);
      return `[Package #${idx + 1}] ${parts.join(' ')}`;
    });
    text += `\n[Extracted Link Data]\n${lines.join('\n')}`;
  } else if (orderIds.length > 0 || trackingNumbers.length > 0) {
    const metaTokens: string[] = [];
    if (orderIds.length > 0) metaTokens.push(...orderIds.map((o) => `Order ID: ${o}`));
    if (trackingNumbers.length > 0) metaTokens.push(...trackingNumbers.map((t) => `Tracking: ${t}`));
    text += `\n[Extracted Link Data] ${metaTokens.join(' ')}`;
  }

  return text;
}

const SHIPPING_KEYWORDS = [
  'shipped', 'tracking', 'dispatched', 'parcel', 'delivery',
  'zásilka', 'zasilka', 'balík', 'balik', 'odesláno', 'odeslano', 'doručení', 'doruceni', 'přepravě', 'preprave',
];

/**
 * Searches Gmail for shipping emails (EN + CZ keywords) received after the given epoch second,
 * skips IDs already in processed_emails, and returns the rest with their text cleaned.
 */
export async function fetchUnreadShippingEmails(accessToken: string, afterEpochSeconds: number): Promise<ParsedEmail[]> {
  const listUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  listUrl.searchParams.set('q', `after:${afterEpochSeconds} (${SHIPPING_KEYWORDS.join(' OR ')})`);

  const listResponse = await fetch(listUrl.toString(), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!listResponse.ok) {
    const errorBody = await listResponse.text();
    throw new Error(
      `Failed to query Gmail messages (${listResponse.status} ${listResponse.statusText}): ${errorBody}`
    );
  }

  const listData = (await listResponse.json()) as GmailListResponse;
  const messages = listData.messages || [];

  const unprocessed = messages.filter((msg) => !isEmailProcessed(msg.id));
  const parsedEmails: ParsedEmail[] = [];

  for (const item of unprocessed) {
    const detailUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=full`;
    const detailResponse = await fetch(detailUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!detailResponse.ok) {
      const errorBody = await detailResponse.text();
      throw new Error(
        `Failed to fetch message details for ${item.id} (${detailResponse.status} ${detailResponse.statusText}): ${errorBody}`
      );
    }

    const msg = (await detailResponse.json()) as GmailMessageResponse;

    const headers = msg.payload?.headers || [];
    const getHeader = (name: string): string =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

    const subject = getHeader('Subject');
    const sender = getHeader('From');

    const receivedAtIso = new Date(Number(msg.internalDate)).toISOString();

    const { plain, html } = extractMimeBodies(msg.payload);
    const plainText = plain.join('\n').trim();

    // A real plain-text part is used as is; a stub (under 100 chars) means the HTML is the email
    let cleanBody = '';
    const htmlText = html.join('\n');
    if (plainText.length >= 100) {
      cleanBody = stripInvisible(plainText)
        .split('\n')
        .map((line) => line.replace(/[^\S\r\n]+/g, ' ').trimEnd())
        .join('\n');
      if (htmlText) {
        const { orderIds, trackingNumbers } = extractUrlIdentifiers(htmlText);
        const metaTokens: string[] = [];
        for (const o of orderIds) {
          if (!cleanBody.includes(o)) metaTokens.push(`Order ID: ${o}`);
        }
        for (const t of trackingNumbers) {
          if (!cleanBody.includes(t)) metaTokens.push(`Tracking: ${t}`);
        }
        if (metaTokens.length > 0) {
          cleanBody += `\n[Extracted Link Data] ${metaTokens.join(' ')}`;
        }
      }
    } else {
      cleanBody = cleanHtml(htmlText);
    }

    parsedEmails.push({
      gmailMessageId: msg.id,
      threadId: msg.threadId,
      subject,
      sender,
      receivedAtIso,
      cleanBody,
    });
  }

  return parsedEmails;
}
