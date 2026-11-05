import { markEmailProcessed, reconcilePackage, recordExtractionAttempt } from './db.ts';
import { getValidAccessToken, fetchUnreadShippingEmails } from './gmail.ts';
import { extractBatchWithGemini } from './extractor.ts';
import { syncCarrierStatuses } from './carrier.ts';
import type { BatchExtractionResult, ExtractedShipment, ParsedEmail } from './types.ts';
import { isValidTrackingNumber } from './rules.ts';

const LOOKBACK_DAYS = 30;
/** Syncs an email may go unanswered by Gemini before it is given up on (marked not shipping). */
const MAX_EXTRACTION_ATTEMPTS = 3;
const SHIPPING_KEYWORDS = [
  'shipped', 'tracking', 'dispatched', 'parcel', 'delivery',
  'zásilka', 'zasilka', 'balík', 'balik', 'odesláno', 'odeslano', 'doručení', 'doruceni', 'přepravě', 'preprave',
];

export interface SyncResult {
  ingested: number;
  reconciled: number;
  carrierUpdates?: number;
  /** Set when the 17TRACK stage failed; emails were still ingested and reconciled. */
  carrierError?: string;
}

/** Shipments for one email from Gemini's answer: none when it says "not shipping". */
export function selectShipments(email: ParsedEmail, geminiResult: BatchExtractionResult): ExtractedShipment[] {
  const shipments = geminiResult.isShipping ? geminiResult.shipments : [];
  return consolidateShipments(email, shipments.filter((s) => s.isShipping));
}

const LINK_DATA_MARKER = '[Extracted Link Data]';

/** Order/tracking pairs that gmail.ts found in the email's links (the "[Extracted Link Data]" block). */
function linkedCodes(email: ParsedEmail): Array<{ orderId: string | null; tracking: string }> {
  const at = email.cleanBody.indexOf(LINK_DATA_MARKER);
  if (at < 0) return [];
  const block = email.cleanBody.slice(at);
  return [...block.matchAll(/(?:Order ID:\s*([A-Za-z0-9_-]+)\s+)?Tracking:\s*([A-Za-z0-9]+)/g)]
    .map((m) => ({ orderId: m[1] ?? null, tracking: m[2] }))
    .filter((p) => isValidTrackingNumber(p.tracking));
}

/**
 * Turns an email's shipments into one per parcel, independent of extractor or carrier:
 *  - shipments with the same order ID collapse into one; the code named in the subject or visible
 *    text is the main one, the others become alternates;
 *  - a different code that the email's links pair with the same order becomes an alternate
 *    (AliExpress shows the current code in the text and an earlier one only in its tracking link).
 */
export function consolidateShipments(email: ParsedEmail, shipments: ExtractedShipment[]): ExtractedShipment[] {
  const visibleText = (email.subject + '\n' + email.cleanBody.split(LINK_DATA_MARKER)[0]).toUpperCase();
  const named = (s: ExtractedShipment) => Boolean(s.trackingNumber && visibleText.includes(s.trackingNumber.toUpperCase()));

  const result: ExtractedShipment[] = [];
  const byOrder = new Map<string, ExtractedShipment[]>();
  for (const s of shipments) {
    if (!s.orderId) result.push({ ...s });
    else byOrder.set(s.orderId.toLowerCase(), [...(byOrder.get(s.orderId.toLowerCase()) ?? []), s]);
  }
  for (const group of byOrder.values()) {
    const tracked = group.filter((s) => s.trackingNumber);
    const main = tracked.find(named) ?? tracked.at(-1) ?? group[0];
    const codes = new Set(group.flatMap((s) => [s.trackingNumber, ...(s.altTrackingNumbers ?? [])]).filter((c): c is string => Boolean(c)));
    codes.delete(main.trackingNumber ?? '');
    const summary = group.map((s) => s.itemSummary).reduce((a, b) => ((b?.length ?? 0) > (a?.length ?? 0) ? b : a), null as string | null | undefined);
    result.push({ ...main, itemSummary: summary ?? main.itemSummary, altTrackingNumbers: [...codes] });
  }

  const links = linkedCodes(email);
  for (const s of result) {
    if (!s.trackingNumber || !s.orderId) continue;
    const alts = new Set(s.altTrackingNumbers ?? []);
    for (const link of links) {
      const sameOrder = link.orderId?.toLowerCase() === s.orderId.toLowerCase();
      if (sameOrder && link.tracking.toUpperCase() !== s.trackingNumber.toUpperCase()) alts.add(link.tracking);
    }
    s.altTrackingNumbers = [...alts];
  }
  return result;
}

function geminiKey(): string | undefined {
  return process.env.GEMINI_API_KEY?.trim() || undefined;
}

/**
 * Extracts shipments with Gemini (the only extractor). `extracted` holds an entry for each email
 * Gemini answered (an empty array when it is not shipping); `failed` lists emails whose batch failed.
 */
export async function extractEmails(
  emails: ParsedEmail[]
): Promise<{ extracted: Map<string, ExtractedShipment[]>; failed: Set<string> }> {
  const apiKey = geminiKey();
  if (!apiKey || emails.length === 0) return { extracted: new Map(), failed: new Set() };
  console.log(`[SYNC] Extracting ${emails.length} emails with Gemini...`);
  const { results, failed } = await extractBatchWithGemini(emails, apiKey);
  const extracted = new Map(
    emails
      .filter((e) => results.has(e.gmailMessageId))
      .map((e) => [e.gmailMessageId, selectShipments(e, results.get(e.gmailMessageId)!)] as const)
  );
  return { extracted, failed };
}

/**
 * Extracts and reconciles emails into package records. Answered emails are marked processed;
 * unanswered ones stay unprocessed so the next sync retries them. Emails in a failed Gemini batch
 * are retried indefinitely; ones Gemini answered around are given up after MAX_EXTRACTION_ATTEMPTS.
 */
export async function ingestEmails(emails: ParsedEmail[]): Promise<number> {
  if (emails.length > 0 && !geminiKey()) {
    console.warn('[SYNC] GEMINI_API_KEY is not set: emails are left unprocessed until it is.');
    return 0;
  }
  const { extracted, failed } = await extractEmails(emails);
  let reconciled = 0;
  // Gmail lists newest first; apply emails in the order they happened so the newest code wins
  const chronological = [...emails].sort((a, b) => a.receivedAtIso.localeCompare(b.receivedAtIso));
  for (const email of chronological) {
    try {
      const shipments = extracted.get(email.gmailMessageId);
      if (!shipments) {
        // Gemini unreachable / over quota: just retry next sync, however long the outage lasts
        if (failed.has(email.gmailMessageId)) continue;
        // Gemini answered the batch but left this email out: give up after a few syncs
        const attempts = recordExtractionAttempt(email.gmailMessageId);
        if (attempts >= MAX_EXTRACTION_ATTEMPTS) {
          console.warn(`[SYNC] Gemini gave no answer for "${email.subject}" after ${attempts} syncs; skipping it.`);
          markEmailProcessed(email.gmailMessageId, email.receivedAtIso, false);
        }
        continue;
      }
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

    if (carrierRes.error) {
      console.warn(
        `[SYNC] Incomplete: reconciled ${reconciled} email updates, but the 17TRACK stage failed (${carrierRes.error}). Live statuses are unchanged since the last successful sync.`
      );
    } else {
      console.log(
        `[SYNC] Completed! Reconciled ${reconciled} email updates, ${carrierRes.updated} carrier status changes.`
      );
    }
    return { ingested: emails.length, reconciled, carrierUpdates: carrierRes.updated, carrierError: carrierRes.error };
  } finally {
    isSyncing = false;
  }
}
