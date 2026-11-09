import { setTimeout as sleep } from 'node:timers/promises';
import type { BatchExtractionResult, ExtractedShipment, PackageStatus, ParsedEmail } from './types.ts';
import { isValidTrackingNumber, isValidOrderId } from './rules.ts';

const GEMINI_BATCH_SIZE = 5;
const GEMINI_MAX_RETRIES = 3;
const GEMINI_TIMEOUT_MS = 60_000;
const MIN_GEMINI_INTERVAL_MS = 4_200;
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash';
let lastGeminiCallMs = 0;

/**
 * Ensures at least MIN_GEMINI_INTERVAL_MS between Gemini calls to stay within free-tier limits (15 RPM).
 */
async function paceGeminiRequest(): Promise<void> {
  const elapsed = Date.now() - lastGeminiCallMs;
  if (elapsed < MIN_GEMINI_INTERVAL_MS) {
    await sleep(MIN_GEMINI_INTERVAL_MS - elapsed);
  }
  lastGeminiCallMs = Date.now();
}

/** Drops placeholder identifiers and derives status: emails never decide delivery, 17TRACK does. */
function cleanIdentifiers(
  trackingNumber?: string | null,
  orderId?: string | null
): { trackingNumber: string | null; orderId: string | null; status: PackageStatus } {
  let t = trackingNumber?.trim() || null;
  const o = orderId?.trim() && isValidOrderId(orderId) ? orderId.trim() : null;
  if (!isValidTrackingNumber(t)) t = null;
  if (t && o && t === o) t = null;
  return { trackingNumber: t, orderId: o, status: t ? 'shipped' : 'ordered' };
}

function trimOrNull(v?: string | null): string | null {
  return v?.trim() ? v.trim() : null;
}

const BATCH_SYSTEM_INSTRUCTION = `You extract physical parcel tracking data from emails.
For each input email, set isShipping=true ONLY for e-commerce order confirmations or parcel shipping updates for physical goods sent via postal or courier services.
Set isShipping=false for:
- Restaurant or grocery deliveries (Uber Eats, Wolt, Bolt Food, DoorDash, Rohlik, Kosik)
- Digital purchases, Steam games, software licenses, SaaS invoices, bank statements
- Airline tickets, train tickets, hotel bookings, event tickets
- Marketing newsletters, discount promos, or review requests
Only report a trackingNumber that the email presents as a shipment or tracking number, or that appears in a carrier tracking link or the [Extracted Link Data] block. Never report pickup codes, PINs, phone numbers, customer, invoice or account numbers, or unlabelled numbers as a trackingNumber; if there is no such code, set trackingNumber to null.
Output one shipment per physical parcel. If an email lists several parcels with their own tracking numbers, output one entry each.
If the same parcel has several codes (e.g. the current code in the text and an earlier code only in a link or the [Extracted Link Data] block), report the code named in the text as trackingNumber and the others in altTrackingNumbers.`;

const BATCH_RESPONSE_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      gmailMessageId: { type: 'STRING' },
      isShipping: { type: 'BOOLEAN' },
      shipments: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            orderId: { type: 'STRING' },
            trackingNumber: { type: 'STRING' },
            carrier: { type: 'STRING' },
            merchant: { type: 'STRING' },
            itemSummary: { type: 'STRING' },
            status: {
              type: 'STRING',
              enum: ['ordered', 'shipped', 'out_for_delivery', 'delivered', 'exception'],
            },
            latestLocation: { type: 'STRING' },
            lastEventText: { type: 'STRING' },
            altTrackingNumbers: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['orderId', 'trackingNumber', 'carrier', 'merchant', 'itemSummary', 'status'],
        },
      },
    },
    required: ['gmailMessageId', 'isShipping', 'shipments'],
  },
};

async function callGemini(endpoint: string, requestBody: unknown): Promise<BatchExtractionResult[]> {
  for (let attempt = 0; ; attempt++) {
    await paceGeminiRequest();
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      });
    } catch (err) {
      // Timeouts and network errors are transient: retry like a 503
      if (attempt < GEMINI_MAX_RETRIES) {
        console.warn(`[GEMINI] Request failed (${err instanceof Error ? err.name : 'error'}), retrying (${attempt + 1}/${GEMINI_MAX_RETRIES})`);
        await sleep(Math.pow(2, attempt + 1) * 2000);
        continue;
      }
      throw err;
    }

    if (res.ok) {
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]') as BatchExtractionResult[];
    }

    if ((res.status === 429 || res.status >= 500) && attempt < GEMINI_MAX_RETRIES) {
      const retryHeader = Number(res.headers.get('retry-after'));
      const waitMs = retryHeader > 0 ? retryHeader * 1000 : Math.pow(2, attempt + 1) * 2000;
      await sleep(waitMs);
      continue;
    }

    throw new Error(`Gemini API error (HTTP ${res.status}): ${await res.text()}`);
  }
}

export interface GeminiBatchOutcome {
  /** One entry per email Gemini answered for, keyed by Gmail message ID. */
  results: Map<string, BatchExtractionResult>;
  /** Emails whose batch failed (after retries): Gemini never saw an answer for them. */
  failed: Set<string>;
}

/**
 * Batched Gemini extraction: sends GEMINI_BATCH_SIZE emails per request, with pacing and 429/5xx backoff.
 * Returns one result per email that Gemini answered for, keyed by Gmail message ID.
 */
export async function extractBatchWithGemini(
  emails: ParsedEmail[],
  apiKey = process.env.GEMINI_API_KEY
): Promise<GeminiBatchOutcome> {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required for batch Gemini extraction');
  }

  const results = new Map<string, BatchExtractionResult>();
  const failed = new Set<string>();
  const model = process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  for (let i = 0; i < emails.length; i += GEMINI_BATCH_SIZE) {
    const chunk = emails.slice(i, i + GEMINI_BATCH_SIZE);
    let parsedChunk: BatchExtractionResult[];
    try {
      parsedChunk = await callGemini(endpoint, {
      systemInstruction: { parts: [{ text: BATCH_SYSTEM_INSTRUCTION }] },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: JSON.stringify(
                chunk.map((e) => ({
                  gmailMessageId: e.gmailMessageId,
                  sender: e.sender,
                  subject: e.subject,
                  receivedAtIso: e.receivedAtIso,
                  body: e.cleanBody,
                }))
              ),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: BATCH_RESPONSE_SCHEMA,
      },
      });
    } catch (err) {
      // These emails get no result: they stay unprocessed and are retried on the next sync
      console.warn(`[GEMINI] Batch of ${chunk.length} emails failed, retrying them next sync:`, err instanceof Error ? err.message : String(err));
      chunk.forEach((e) => failed.add(e.gmailMessageId));
      continue;
    }

    for (const item of parsedChunk) {
      const isShipping = Boolean(item.isShipping);
      results.set(item.gmailMessageId, {
        gmailMessageId: item.gmailMessageId,
        isShipping,
        shipments: (item.shipments || []).map((s) => ({
          isShipping,
          ...cleanIdentifiers(s.trackingNumber, s.orderId),
          carrier: trimOrNull(s.carrier),
          merchant: trimOrNull(s.merchant),
          itemSummary: trimOrNull(s.itemSummary),
          latestLocation: trimOrNull(s.latestLocation),
          lastEventText: trimOrNull(s.lastEventText),
          altTrackingNumbers: (s.altTrackingNumbers ?? [])
            .map((t) => t.trim())
            .filter((t) => isValidTrackingNumber(t) && t.toLowerCase() !== (s.orderId ?? '').trim().toLowerCase()),
        })),
      });
    }
  }

  return { results, failed };
}
