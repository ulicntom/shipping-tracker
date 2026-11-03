import type {
  GmailListResponse,
  GmailMessagePart,
  GmailMessageResponse,
  OAuthTokens,
  ParsedEmail,
} from './types.ts';
import { getTokens, isEmailProcessed, markEmailProcessed, saveTokens } from './db.ts';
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

  // If active tokens exist and > 60s remain before expiration, return accessToken
  if (tokens && Date.now() < tokens.expiresAtMs - 60000) {
    return tokens.accessToken;
  }

  if (!refreshToken) {
    throw new Error('No refresh token available to refresh Google OAuth access token.');
  }

  // Otherwise POST to https://oauth2.googleapis.com/token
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

/**
 * Recursively traverses a Gmail message payload to collect text/plain and text/html bodies.
 */
export function extractMimeBodies(part?: GmailMessagePart): { plain: string[]; html: string[] } {
  const result: { plain: string[]; html: string[] } = { plain: [], html: [] };

  if (!part) {
    return result;
  }

  function traverse(current: GmailMessagePart) {
    const mimeType = current.mimeType?.toLowerCase();
    if (mimeType === 'text/plain' && current.body?.data) {
      try {
        const decoded = Buffer.from(current.body.data, 'base64url').toString('utf-8');
        result.plain.push(decoded);
      } catch {
        // Skip un-decodable body part
      }
    } else if (mimeType === 'text/html' && current.body?.data) {
      try {
        const decoded = Buffer.from(current.body.data, 'base64url').toString('utf-8');
        result.html.push(decoded);
      } catch {
        // Skip un-decodable body part
      }
    }

    if (Array.isArray(current.parts)) {
      for (const subPart of current.parts) {
        traverse(subPart);
      }
    }
  }

  traverse(part);
  return result;
}

export interface UrlIdentifierPair {
  orderId?: string;
  trackingNumber?: string;
}

/**
 * Extracts order IDs and tracking numbers embedded inside HTML attributes/links (e.g. AliExpress, Arvato/Uniqlo).
 */
export function extractUrlIdentifiers(html: string): {
  orderIds: string[];
  trackingNumbers: string[];
  pairs: UrlIdentifierPair[];
} {
  const orderIds = new Set<string>();
  const trackingNumbers = new Set<string>();
  const pairs: UrlIdentifierPair[] = [];

  if (!html) return { orderIds: [], trackingNumbers: [], pairs: [] };

  // 1. Direct paired query parameter matching in URLs (e.g. tradeOrderId=...&trackingNumber=...)
  const linkMatches = html.matchAll(/href="([^"]+)"/gi);
  for (const m of linkMatches) {
    const url = m[1];
    const oMatch = url.match(/(?:tradeOrderId|o_ids|order_id|orderId|order_number)=([a-zA-Z0-9_-]{5,35})/i);
    const tMatch = url.match(/(?:trackingNumber|parcelNumbers|piececode|tracking_number|trackingNo|trackNumber)=([a-zA-Z0-9]{6,35})/i);

    if (oMatch || tMatch) {
      const oId = oMatch && isValidOrderId(oMatch[1]) ? oMatch[1] : undefined;
      const tNum = tMatch && isValidTrackingNumber(tMatch[1]) && tMatch[1] !== oId ? tMatch[1] : undefined;
      if (oId) orderIds.add(oId);
      if (tNum) trackingNumbers.add(tNum);
      if (oId || tNum) {
        // Only add if not already in pairs
        const exists = pairs.some((p) => p.orderId === oId && p.trackingNumber === tNum);
        if (!exists) {
          pairs.push({ orderId: oId, trackingNumber: tNum });
        }
      }
    }
  }

  // 2. Base64 tracking redirects (e.g. Arvato / Uniqlo tracking services)
  const base64Matches = html.matchAll(/email-link-tracking\/([a-zA-Z0-9+/=]{20,})/gi);
  for (const m of base64Matches) {
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf-8');
      const subOId = decoded.match(/(?:orderid|order_id)=([a-zA-Z0-9_-]{5,35})/i);
      const subTrack = decoded.match(/(?:tracking|parcelNumbers|piececode)=([a-zA-Z0-9]{6,35})/i);
      const oId = subOId && subOId[1] && isValidOrderId(subOId[1]) ? subOId[1] : undefined;
      const tNum = subTrack && subTrack[1] && isValidTrackingNumber(subTrack[1]) && subTrack[1] !== oId ? subTrack[1] : undefined;
      if (oId) orderIds.add(oId);
      if (tNum) trackingNumbers.add(tNum);
      if (oId || tNum) {
        const exists = pairs.some((p) => p.orderId === oId && p.trackingNumber === tNum);
        if (!exists) {
          pairs.push({ orderId: oId, trackingNumber: tNum });
        }
      }
    } catch {
      // Ignore invalid base64 payloads
    }
  }

  return {
    orderIds: Array.from(orderIds),
    trackingNumbers: Array.from(trackingNumbers),
    pairs,
  };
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

/**
 * Searches Gmail for shipping-related emails, skips already processed IDs,
 * fetches detail payloads, extracts clean text, and returns structured ParsedEmail objects.
 */
export async function fetchUnreadShippingEmails(
  accessToken: string,
  afterEpochSeconds: number,
  options?: { autoMark?: boolean; query?: string }
): Promise<ParsedEmail[]> {
  const defaultQuery = `after:${afterEpochSeconds} (shipped OR tracking OR dispatched OR parcel OR delivery)`;
  const query = options?.query ?? defaultQuery;
  const listUrl = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  listUrl.searchParams.set('q', query);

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

  // Filter returned message IDs against isEmailProcessed(id) before making detail requests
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

    // Extract Subject and From headers (case-insensitive match on header.name)
    const headers = msg.payload?.headers || [];
    const getHeader = (name: string): string =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

    const subject = getHeader('Subject');
    const sender = getHeader('From');

    // Convert internalDate using new Date(Number(msg.internalDate)).toISOString()
    const receivedAtIso = new Date(Number(msg.internalDate)).toISOString();

    // Traverse payload and payload.parts recursively
    const { plain, html } = extractMimeBodies(msg.payload);
    const plainText = plain.join('\n').trim();

    // If text/plain is at least 100 characters long, use it; otherwise use cleaned text/html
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

    if (options?.autoMark) {
      markEmailProcessed(msg.id, receivedAtIso, true);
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
