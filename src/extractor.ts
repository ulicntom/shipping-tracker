import { setTimeout } from 'node:timers/promises';
import type { ExtractedShipment, PackageStatus, ParsedEmail } from './types.ts';

let lastGeminiCallTime = 0;

/**
 * Ensures at least `minDelayMs` has passed between Gemini API calls to stay within free-tier rate limits (15 RPM).
 */
async function paceGeminiRequest(minDelayMs: number = 4000): Promise<void> {
  const now = Date.now();
  const timeSinceLastCall = now - lastGeminiCallTime;
  if (timeSinceLastCall < minDelayMs) {
    await setTimeout(minDelayMs - timeSinceLastCall);
  }
  lastGeminiCallTime = Date.now();
}

/**
 * Extracts structured shipping data from an email using Google Gemini 2.0/2.5 Flash with native responseSchema.
 */
export async function extractWithGemini(
  email: ParsedEmail,
  apiKey: string
): Promise<ExtractedShipment> {
  await paceGeminiRequest(4000);

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`;

  const prompt = `Analyze this email and extract parcel delivery and order information.
Email Subject: ${email.subject}
Email Sender: ${email.sender}
Email Body:
${email.cleanBody}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isShipping: {
              type: 'BOOLEAN',
              description: 'True if this email is an order confirmation, package dispatch, or shipping delivery notification.',
            },
            orderId: {
              type: 'STRING',
              description: 'The retailer order number or purchase ID (e.g. 112-1234567-1234567 or ORDER-8899), or empty string if not found.',
            },
            trackingNumber: {
              type: 'STRING',
              description: 'The parcel tracking number or courier waybill code, or empty string if not yet provided.',
            },
            carrier: {
              type: 'STRING',
              description: 'The shipping carrier name (e.g. UPS, FedEx, USPS, DHL, Amazon Logistics, DPD, Royal Mail), or empty string.',
            },
            merchant: {
              type: 'STRING',
              description: 'The store or seller name (e.g. Amazon, Apple, eBay, AliExpress, Best Buy), or empty string.',
            },
            itemSummary: {
              type: 'STRING',
              description: 'Concise summary of physical items ordered (e.g. "Wireless Gaming Mouse", "2x Black T-Shirts"), or empty string.',
            },
            status: {
              type: 'STRING',
              enum: ['ordered', 'shipped', 'out_for_delivery', 'delivered', 'exception'],
              description: 'Current delivery status implied by this specific email.',
            },
            latestLocation: {
              type: 'STRING',
              description: 'City/facility or transit location mentioned, or empty string.',
            },
          },
          required: ['isShipping', 'status'],
        },
      },
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini API error (${response.status} ${response.statusText}): ${errorText}`);
  }

  const json = (await response.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{ text?: string }>;
      };
    }>;
  };

  const rawOutput = json.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawOutput) {
    throw new Error('Gemini API returned an empty response.');
  }

  const parsed = JSON.parse(rawOutput) as {
    isShipping: boolean;
    orderId?: string;
    trackingNumber?: string;
    carrier?: string;
    merchant?: string;
    itemSummary?: string;
    status: PackageStatus;
    latestLocation?: string;
  };

  return {
    isShipping: Boolean(parsed.isShipping),
    orderId: parsed.orderId ? parsed.orderId.trim() : null,
    trackingNumber: parsed.trackingNumber ? parsed.trackingNumber.trim() : null,
    carrier: parsed.carrier ? parsed.carrier.trim() : null,
    merchant: parsed.merchant ? parsed.merchant.trim() : null,
    itemSummary: parsed.itemSummary ? parsed.itemSummary.trim() : null,
    status: parsed.status || 'ordered',
    latestLocation: parsed.latestLocation ? parsed.latestLocation.trim() : null,
  };
}

/**
 * Deterministic regex and heuristic extractor for offline or fallback operation.
 */
export function extractWithRegex(email: ParsedEmail): ExtractedShipment {
  const fullText = `${email.subject}\n${email.sender}\n${email.cleanBody}`;

  // 1. Carrier tracking numbers
  let trackingNumber: string | null = null;
  let carrier: string | null = null;

  const upsMatch = fullText.match(/\b(1Z[0-9A-Z]{16})\b/i);
  const uspsMatch = fullText.match(/\b(94[0-9]{20}|92[0-9]{20}|[A-Z]{2}[0-9]{9}US)\b/i);
  const fedexMatch = fullText.match(/\b([0-9]{12}|[0-9]{15}|[0-9]{20})\b/);
  const amazonTbaMatch = fullText.match(/\b(TBA[0-9]{12})\b/i);
  const dhlMatch = fullText.match(/\b([0-9]{10})\b/);

  if (upsMatch) {
    trackingNumber = upsMatch[1];
    carrier = 'UPS';
  } else if (amazonTbaMatch) {
    trackingNumber = amazonTbaMatch[1];
    carrier = 'Amazon Logistics';
  } else if (uspsMatch) {
    trackingNumber = uspsMatch[1];
    carrier = 'USPS';
  } else if (fedexMatch && (fullText.includes('FedEx') || fullText.includes('fedex'))) {
    trackingNumber = fedexMatch[1];
    carrier = 'FedEx';
  } else if (dhlMatch && (fullText.includes('DHL') || fullText.includes('dhl'))) {
    trackingNumber = dhlMatch[1];
    carrier = 'DHL Express';
  }

  // 2. Order ID
  let orderId: string | null = null;
  const amazonOrderMatch = fullText.match(/\b([0-9]{3}-[0-9]{7}-[0-9]{7})\b/);
  const genericOrderMatch = fullText.match(/(?:order\s*#|order\s*id|order\s*number)[:\s#]*([A-Z0-9-]{6,25})\b/i);

  if (amazonOrderMatch) {
    orderId = amazonOrderMatch[1];
  } else if (genericOrderMatch) {
    orderId = genericOrderMatch[1];
  }

  // 3. Merchant detection
  let merchant: string | null = null;
  const senderLower = email.sender.toLowerCase();
  const subjectLower = email.subject.toLowerCase();

  if (senderLower.includes('amazon') || subjectLower.includes('amazon')) {
    merchant = 'Amazon';
  } else if (senderLower.includes('apple') || subjectLower.includes('apple')) {
    merchant = 'Apple';
  } else if (senderLower.includes('aliexpress') || subjectLower.includes('aliexpress')) {
    merchant = 'AliExpress';
  } else if (senderLower.includes('ebay') || subjectLower.includes('ebay')) {
    merchant = 'eBay';
  } else if (senderLower.includes('bestbuy') || subjectLower.includes('best buy')) {
    merchant = 'Best Buy';
  } else if (senderLower.includes('walmart')) {
    merchant = 'Walmart';
  } else if (senderLower.includes('target')) {
    merchant = 'Target';
  } else if (carrier) {
    merchant = carrier;
  }

  // 4. Status detection
  let status: PackageStatus = 'ordered';
  const textLower = fullText.toLowerCase();

  if (textLower.includes('delivered') || textLower.includes('has arrived') || textLower.includes('package was delivered')) {
    status = 'delivered';
  } else if (textLower.includes('out for delivery') || textLower.includes('on its way to your door')) {
    status = 'out_for_delivery';
  } else if (textLower.includes('shipped') || textLower.includes('dispatched') || textLower.includes('in transit') || trackingNumber) {
    status = 'shipped';
  } else {
    status = 'ordered';
  }

  // 5. Item summary heuristic from subject
  let itemSummary: string | null = null;
  const subjectClean = email.subject.replace(/^(fwd|re|your order of|your amazon\.com order of|order confirmation for|shipment update:?)\s*/i, '').trim();
  if (subjectClean.length > 3) {
    itemSummary = subjectClean.slice(0, 100);
  }

  const isShipping = Boolean(trackingNumber || orderId || /ship|delivery|tracking|package|order/i.test(fullText));

  return {
    isShipping,
    orderId,
    trackingNumber,
    carrier,
    merchant,
    itemSummary,
    status,
    latestLocation: null,
  };
}

/**
 * Unified extractor: uses Gemini Flash when GEMINI_API_KEY is available,
 * with seamless fallback to deterministic regex.
 */
export async function extractShipment(email: ParsedEmail): Promise<ExtractedShipment> {
  const apiKey = process.env.GEMINI_API_KEY;

  if (apiKey && apiKey.trim().length > 0) {
    try {
      return await extractWithGemini(email, apiKey.trim());
    } catch (err) {
      console.warn(
        `\x1b[33m[WARN] Gemini extraction failed for ${email.gmailMessageId}, falling back to Regex: ${err instanceof Error ? err.message : String(err)}\x1b[0m`
      );
    }
  }

  return extractWithRegex(email);
}
