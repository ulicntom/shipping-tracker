import { markEmailProcessed, reconcilePackage } from './db.ts';
import { getValidAccessToken, fetchUnreadShippingEmails } from './gmail.ts';
import { extractBatchWithGemini, extractShipmentsWithRegex } from './extractor.ts';
import { syncCarrierStatuses } from './carrier.ts';
import type { BatchExtractionResult, ExtractedShipment, ParsedEmail } from './types.ts';

const LOOKBACK_DAYS = 30;
const SHIPPING_KEYWORDS = [
  'shipped', 'tracking', 'dispatched', 'parcel', 'delivery',
  'zásilka', 'zasilka', 'balík', 'balik', 'odesláno', 'odeslano', 'doručení', 'doruceni', 'přepravě', 'preprave',
];

export interface SyncResult {
  ingested: number;
  reconciled: number;
  carrierUpdates?: number;
}

/**
 * Picks the shipments for one email. Gemini's answer wins when it has one, including
 * "not shipping"; regex is used only when Gemini is off, failed, or skipped this email.
 */
export function selectShipments(email: ParsedEmail, geminiResult?: BatchExtractionResult): ExtractedShipment[] {
  const shipments = geminiResult
    ? geminiResult.isShipping
      ? geminiResult.shipments
      : []
    : extractShipmentsWithRegex(email);
  return shipments.filter((s) => s.isShipping);
}

function geminiKey(): string | undefined {
  if (process.env.EXTRACTION_MODE === 'regex') return undefined;
  return process.env.GEMINI_API_KEY?.trim() || undefined;
}

/**
 * Extracts shipments for every email (Gemini batch when enabled, regex otherwise), without touching the DB.
 * Emails that are not shipping-related map to an empty array.
 */
export async function extractEmails(emails: ParsedEmail[]): Promise<Map<string, ExtractedShipment[]>> {
  let geminiResults = new Map<string, BatchExtractionResult>();
  const apiKey = geminiKey();
  if (apiKey && emails.length > 0) {
    console.log(`[SYNC] Batch extracting ${emails.length} emails with Gemini...`);
    try {
      geminiResults = await extractBatchWithGemini(emails, apiKey);
    } catch (err) {
      console.warn('[SYNC] Batch Gemini extraction failed, falling back to deterministic regex:', err);
    }
  }
  return new Map(emails.map((e) => [e.gmailMessageId, selectShipments(e, geminiResults.get(e.gmailMessageId))]));
}

/** Extracts and reconciles emails into package records, marking each email processed. */
export async function ingestEmails(emails: ParsedEmail[]): Promise<number> {
  const extracted = await extractEmails(emails);
  let reconciled = 0;
  // Gmail lists newest first; apply emails in the order they happened so the newest code wins
  const chronological = [...emails].sort((a, b) => a.receivedAtIso.localeCompare(b.receivedAtIso));
  for (const email of chronological) {
    try {
      const shipments = extracted.get(email.gmailMessageId) ?? [];
      for (const shipment of shipments) {
        reconcilePackage({
          threadId: email.threadId,
          messageId: email.gmailMessageId,
          shipment,
          receivedAtIso: email.receivedAtIso,
        });
        reconciled++;
      }
      markEmailProcessed(email.gmailMessageId, email.receivedAtIso, shipments.length > 0);
    } catch (err) {
      console.error(`[SYNC] Failed to process email ${email.gmailMessageId}:`, err);
    }
  }
  return reconciled;
}

/** Gmail search query for shipping emails received after the given epoch second. */
export function shippingQuery(afterEpochSeconds: number): string {
  return `after:${afterEpochSeconds} (${SHIPPING_KEYWORDS.join(' OR ')})`;
}

let isSyncing = false;

/** Full sync: Gmail → extraction → reconciliation → 17TRACK status refresh. */
export async function syncPipeline(): Promise<SyncResult> {
  if (isSyncing) {
    console.log('[SYNC] Sync already in progress, skipping duplicate run.');
    return { ingested: 0, reconciled: 0 };
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    console.warn('[SYNC] GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not set in environment.');
    return { ingested: 0, reconciled: 0 };
  }

  isSyncing = true;
  try {
    const token = await getValidAccessToken(clientId, clientSecret);
    const after = Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 24 * 60 * 60;
    const emails = await fetchUnreadShippingEmails(token, after, { query: shippingQuery(after) });
    console.log(`[SYNC] Found ${emails.length} new unprocessed shipping emails.`);

    const reconciled = await ingestEmails(emails);

    const carrierRes = await syncCarrierStatuses();

    console.log(
      `[SYNC] Completed! Reconciled ${reconciled} email updates, ${carrierRes.updated} carrier status updates.`
    );
    return { ingested: emails.length, reconciled, carrierUpdates: carrierRes.updated };
  } finally {
    isSyncing = false;
  }
}
