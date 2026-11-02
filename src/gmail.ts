import type {
  GmailListResponse,
  GmailMessagePart,
  GmailMessageResponse,
  OAuthTokens,
  ParsedEmail,
} from './types.ts';
import { getTokens, isEmailProcessed, markEmailProcessed, saveTokens } from './db.ts';

/**
 * Validates and retrieves an active OAuth2 access token.
 * Refreshes the token against Google OAuth endpoint if expired or within 60s of expiring.
 */
export async function getValidAccessToken(
  clientId: string,
  clientSecret: string
): Promise<string> {
  const tokens = getTokens();
  if (!tokens) {
    throw new Error('No OAuth tokens found in database. Initial authorization required.');
  }

  // If Date.now() < tokens.expiresAtMs - 60000, return tokens.accessToken
  if (Date.now() < tokens.expiresAtMs - 60000) {
    return tokens.accessToken;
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
      refresh_token: tokens.refreshToken,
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
    refreshToken: data.refresh_token || tokens.refreshToken,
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

/**
 * Strips HTML tags, removes script/style/head/svg tags, converts <br> and </p> to newlines,
 * collapses multiple spaces/newlines, and slices the result to 4,000 characters.
 */
export function cleanHtml(html: string): string {
  // 1. Remove <style>, <script>, <head>, and <svg> blocks
  let text = html.replace(/<(style|script|head|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  text = text.replace(/<(style|script|head|svg)\b[^>]*\/>/gi, '');

  // 2. Convert <br> and </p> to newlines
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p\s*>/gi, '\n');

  // 3. Strip remaining HTML tags
  text = text.replace(/<[^>]+>/g, '');

  // Decode common HTML entities
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'");

  // 4. Collapse multiple spaces/newlines
  text = text
    .split('\n')
    .map((line) => line.replace(/[^\S\r\n]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');

  // 5. Slice the final string to 4,000 characters
  return text.slice(0, 4000);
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
    if (plainText.length >= 100) {
      cleanBody = plainText;
    } else {
      const htmlText = html.join('\n');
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
