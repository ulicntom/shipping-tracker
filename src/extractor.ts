import { setTimeout as sleep } from 'node:timers/promises';
import type { BatchExtractionResult, ExtractedShipment, PackageStatus, ParsedEmail } from './types.ts';
import { isValidTrackingNumber, isValidOrderId } from './db.ts';

const MIN_GEMINI_INTERVAL_MS = 4_200;
let lastGeminiCallMs = 0;

/**
 * Ensures at least `minDelayMs` has passed between Gemini API calls to stay within free-tier rate limits (15 RPM).
 */
async function paceGeminiRequest(minDelayMs: number = MIN_GEMINI_INTERVAL_MS): Promise<void> {
  const elapsed = Date.now() - lastGeminiCallMs;
  if (elapsed < minDelayMs) {
    await sleep(minDelayMs - elapsed);
  }
  lastGeminiCallMs = Date.now();
}

const BATCH_SYSTEM_INSTRUCTION = `You extract physical parcel tracking data from emails.
For each input email, set isShipping=true ONLY for e-commerce order confirmations or parcel shipping updates for physical goods sent via postal or courier services.
Set isShipping=false for:
- Restaurant or grocery deliveries (Uber Eats, Wolt, Bolt Food, DoorDash, Rohlik, Kosik)
- Digital purchases, Steam games, software licenses, SaaS invoices, bank statements
- Airline tickets, train tickets, hotel bookings, event tickets
- Marketing newsletters, discount promos, or review requests
If a single email contains multiple tracking numbers, output one entry per tracking number in the shipments array.`;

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
          },
          required: ['orderId', 'trackingNumber', 'carrier', 'merchant', 'itemSummary', 'status'],
        },
      },
    },
    required: ['gmailMessageId', 'isShipping', 'shipments'],
  },
};

/**
 * Batched Gemini extraction: sends up to 10 emails in a single request with Retry-After backoff.
 */
export async function extractBatchWithGemini(
  emails: ParsedEmail[],
  apiKey = process.env.GEMINI_API_KEY
): Promise<Map<string, BatchExtractionResult>> {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required for batch Gemini extraction');
  }

  const results = new Map<string, BatchExtractionResult>();
  const batchSize = 5;
  const model = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  for (let i = 0; i < emails.length; i += batchSize) {
    const chunk = emails.slice(i, i + batchSize);
    const promptPayload = chunk.map((e) => ({
      gmailMessageId: e.gmailMessageId,
      sender: e.sender,
      subject: e.subject,
      receivedAtIso: e.receivedAtIso,
      body: e.cleanBody,
    }));

    const requestBody = {
      systemInstruction: { parts: [{ text: BATCH_SYSTEM_INSTRUCTION }] },
      contents: [{ role: 'user', parts: [{ text: JSON.stringify(promptPayload) }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: BATCH_RESPONSE_SCHEMA,
      },
    };

    let parsedChunk: BatchExtractionResult[] = [];
    for (let attempt = 0; attempt <= 3; attempt++) {
      const elapsed = Date.now() - lastGeminiCallMs;
      if (elapsed < MIN_GEMINI_INTERVAL_MS) {
        await sleep(MIN_GEMINI_INTERVAL_MS - elapsed);
      }
      lastGeminiCallMs = Date.now();

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(60_000),
      });

      if (res.ok) {
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]';
        parsedChunk = JSON.parse(rawText) as BatchExtractionResult[];
        break;
      }

      if (res.status === 429 || res.status >= 500) {
        if (attempt === 3) {
          throw new Error(`Gemini API HTTP ${res.status} after 3 retries`);
        }
        const retryHeader = Number(res.headers.get('retry-after'));
        const waitMs =
          !Number.isNaN(retryHeader) && retryHeader > 0
            ? retryHeader * 1000
            : Math.pow(2, attempt + 1) * 2000;
        await sleep(waitMs);
        continue;
      }

      const errBody = await res.text();
      throw new Error(`Gemini API non-retryable error (${res.status}): ${errBody}`);
    }

    for (const item of parsedChunk) {
      const normalizedShipments: ExtractedShipment[] = (item.shipments || []).map((s) => {
        let t = s.trackingNumber?.trim() || null;
        let o = s.orderId?.trim() || null;
        if (!isValidTrackingNumber(t)) t = null;
        if (!isValidOrderId(o)) o = null;
        if (t && o && t === o) t = null;
        return {
          isShipping: Boolean(item.isShipping),
          orderId: o,
          trackingNumber: t,
          carrier: s.carrier?.trim() ? s.carrier.trim() : null,
          merchant: s.merchant?.trim() ? s.merchant.trim() : null,
          itemSummary: s.itemSummary?.trim() ? s.itemSummary.trim() : null,
          status: (s.status as PackageStatus) || 'ordered',
          latestLocation: s.latestLocation?.trim() ? s.latestLocation.trim() : null,
          lastEventText: s.lastEventText?.trim() ? s.lastEventText.trim() : null,
        };
      });

      results.set(item.gmailMessageId, {
        gmailMessageId: item.gmailMessageId,
        isShipping: Boolean(item.isShipping),
        shipments: normalizedShipments,
      });
    }
  }

  return results;
}

/**
 * Extracts structured shipping data from an email using Google Gemini 2.0/2.5 Flash with native responseSchema.
 */
export async function extractWithGemini(
  email: ParsedEmail,
  apiKey: string
): Promise<ExtractedShipment> {
  await paceGeminiRequest(MIN_GEMINI_INTERVAL_MS);

  const model = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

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
            lastEventText: {
              type: 'STRING',
              description: 'Specific status action from the email, such as "Dispatched from sorting center", "Handed over to courier", or "Ready for pickup at AlzaBox", or empty string.',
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
    lastEventText?: string;
  };

  let t = parsed.trackingNumber ? parsed.trackingNumber.trim() : null;
  let o = parsed.orderId ? parsed.orderId.trim() : null;
  if (!isValidTrackingNumber(t)) t = null;
  if (!isValidOrderId(o)) o = null;
  if (t && o && t === o) t = null;

  return {
    isShipping: Boolean(parsed.isShipping),
    orderId: o,
    trackingNumber: t,
    carrier: parsed.carrier ? parsed.carrier.trim() : null,
    merchant: parsed.merchant ? parsed.merchant.trim() : null,
    itemSummary: parsed.itemSummary ? parsed.itemSummary.trim() : null,
    status: parsed.status || 'ordered',
    latestLocation: parsed.latestLocation ? parsed.latestLocation.trim() : null,
    lastEventText: parsed.lastEventText ? parsed.lastEventText.trim() : null,
  };
}

/**
 * Deterministic regex and heuristic extractor for offline or fallback operation.
 * Supports UPS, FedEx, USPS, DHL, Amazon Logistics, and European/Czech carriers
 * (Zásilkovna / Packeta, PPL, DPD, GLS, Česká pošta / Balíkovna).
 */
export function extractWithRegex(email: ParsedEmail): ExtractedShipment {
  const fullText = `${email.subject}\n${email.sender}\n${email.cleanBody}`;
  const textLower = fullText.toLowerCase();
  const senderLower = email.sender.toLowerCase();
  const subjectLower = email.subject.toLowerCase();

  // 1. Carrier tracking numbers & Carrier detection
  let trackingNumber: string | null = null;
  let carrier: string | null = null;

  const upsMatch = fullText.match(/\b(1Z[0-9A-Z]{16})\b/i);
  const yunMatch = fullText.match(/\b(YT[0-9]{16})\b/i);
  const cainiaoMatch = fullText.match(/\b([A-Z]{2}[0-9]{14})\b/i);
  const amazonTbaMatch = fullText.match(/\b(TBA[0-9]{12})\b/i);
  const packetaMatch = fullText.match(/\b(Z[0-9]{9,10})\b/i);
  const ceskaPostaMatch = fullText.match(/\b(DR[0-9]{9,10}[A-Z]{1,2}|NP[0-9]{9,10}[A-Z]{1,2}|RR[0-9]{9}[A-Z]{2}|BA[0-9]{10}[A-Z]{1,2})\b/i);
  const upuS10Match = fullText.match(/\b([A-Z]{2}[0-9]{9}[A-Z]{2})\b/);
  const subjectPkgMatch = email.subject.match(/(?:Package|zásilka|zásilku|balík)\s+([A-Z0-9]{8,25})/i);
  const urlParamMatch = fullText.match(/[?&](?:piececode|parcelNumbers?|shipmentId|tracknum|trackNumber|nums|waybill)=([A-Z0-9]{8,30})/i);
  const kwTrackMatch = fullText.match(/(?:tracking\s*(?:number)?|sledovací\s*číslo|číslo\s*zásilky|číslo\s*balíku|waybill\s*#?)[:\s#]+([A-Z0-9]{8,30})/i);
  const uspsMatch = fullText.match(/\b(94[0-9]{20}|92[0-9]{20}|93[0-9]{20}|[A-Z]{2}[0-9]{9}US)\b/i);
  const fedexMatch = fullText.match(/\b([0-9]{12}|[0-9]{15}|[0-9]{20})\b/);
  const pplMatch = fullText.match(/\b([0-9]{11})\b/);
  const dpdMatch = fullText.match(/\b([0-9]{14})\b/);
  const glsMatch = fullText.match(/\b([0-9]{10,12})\b/);
  const dhlMatch = fullText.match(/\b([0-9]{10})\b/);

  if (upsMatch) {
    trackingNumber = upsMatch[1];
    carrier = 'UPS';
  } else if (yunMatch) {
    trackingNumber = yunMatch[1];
    carrier = 'YunExpress';
  } else if (amazonTbaMatch) {
    trackingNumber = amazonTbaMatch[1];
    carrier = 'Amazon Logistics';
  } else if (packetaMatch || ((textLower.includes('packeta') || textLower.includes('zasilkovna') || textLower.includes('zásilkovna')) && fullText.match(/\b([0-9]{10})\b/))) {
    trackingNumber = packetaMatch ? packetaMatch[1] : fullText.match(/\b([0-9]{10})\b/)![1];
    carrier = 'Packeta';
  } else if (subjectPkgMatch && /^[A-Z0-9]{8,25}$/i.test(subjectPkgMatch[1])) {
    trackingNumber = subjectPkgMatch[1];
    if (trackingNumber.startsWith('DR') || trackingNumber.startsWith('NP')) {
      carrier = textLower.includes('balíkovna') || textLower.includes('balikovna') ? 'Balíkovna' : 'Česká pošta';
    } else if (trackingNumber.endsWith('DE')) {
      carrier = 'DHL Paket / Česká pošta';
    } else if (trackingNumber.endsWith('NL')) {
      carrier = 'PostNL';
    } else if (textLower.includes('ppl') || textLower.includes('ppl.cz')) {
      carrier = 'PPL';
    } else if (textLower.includes('gls') || senderLower.includes('gls')) {
      carrier = 'GLS';
    } else if (email.sender.toLowerCase().includes('aliexpress')) {
      carrier = 'AliExpress Shipping';
    } else {
      carrier = 'Postal';
    }
  } else if (ceskaPostaMatch) {
    trackingNumber = ceskaPostaMatch[1];
    carrier = textLower.includes('balíkovna') || textLower.includes('balikovna') ? 'Balíkovna' : 'Česká pošta';
  } else if (cainiaoMatch && (textLower.includes('cainiao') || textLower.includes('aliexpress') || textLower.includes('ship'))) {
    trackingNumber = cainiaoMatch[1];
    carrier = 'Cainiao';
  } else if (upuS10Match) {
    trackingNumber = upuS10Match[1];
    if (trackingNumber.endsWith('DE')) {
      carrier = textLower.includes('česká pošta') || textLower.includes('ceskaposta') ? 'Česká pošta' : 'DHL Paket';
    } else if (trackingNumber.endsWith('NL')) {
      carrier = 'PostNL';
    } else if (trackingNumber.endsWith('CZ')) {
      carrier = 'Česká pošta';
    } else {
      carrier = 'Česká pošta';
    }
  } else if (uspsMatch) {
    trackingNumber = uspsMatch[1];
    carrier = 'USPS';
  } else if (fedexMatch && textLower.includes('fedex')) {
    trackingNumber = fedexMatch[1];
    carrier = 'FedEx';
  } else if (dhlMatch && textLower.includes('dhl')) {
    trackingNumber = dhlMatch[1];
    carrier = 'DHL Express';
  } else if (pplMatch && (textLower.includes('ppl') || textLower.includes('ppl.cz'))) {
    trackingNumber = pplMatch[1];
    carrier = 'PPL';
  } else if (dpdMatch && textLower.includes('dpd')) {
    trackingNumber = dpdMatch[1];
    carrier = 'DPD';
  } else if (glsMatch && (textLower.includes('gls') || senderLower.includes('gls'))) {
    trackingNumber = glsMatch[1];
    carrier = 'GLS';
  } else if (urlParamMatch && urlParamMatch[1].length >= 9) {
    trackingNumber = urlParamMatch[1];
    carrier = textLower.includes('dhl') ? 'DHL' : textLower.includes('posta') ? 'Česká pošta' : 'Carrier';
  } else if (kwTrackMatch && kwTrackMatch[1].length >= 8) {
    trackingNumber = kwTrackMatch[1];
    carrier = textLower.includes('yun') ? 'YunExpress' : textLower.includes('usps') ? 'USPS' : 'Carrier';
  }

  // 2. Order ID
  let orderId: string | null = null;
  const INVALID_ORDER_WORDS = new Set([
    'number',
    'details',
    'summary',
    'confirmation',
    'status',
    'update',
    'shipped',
    'delivered',
    'package',
    'shipment',
    'information',
  ]);

  const amazonOrderMatch = fullText.match(/\b([0-9]{3}-[0-9]{7}-[0-9]{7})\b/);
  // Match specific multi-word phrases first (e.g. "Order Number:", "Order ID:", "Objednávka č.")
  const specificOrderMatch = fullText.match(
    /(?:order\s*(?:number|id|code|no\.?|#)|objedn[aá]vk[ay]\s*(?:[čc]\.?|#|číslo|cislo))[:\s#]*([A-Z0-9][A-Z0-9_#-]{4,35})\b/i
  );
  // Generic single-word prefix fallback ("Order:", "Objednávka:")
  const genericOrderMatch = fullText.match(
    /(?:order|objedn[aá]vk[ay])[:\s#]+([A-Z0-9][A-Z0-9_#-]{4,35})\b/i
  );

  if (amazonOrderMatch) {
    orderId = amazonOrderMatch[1];
  } else if (specificOrderMatch) {
    const candidate = specificOrderMatch[1].replace(/^#/, '').trim();
    if (!INVALID_ORDER_WORDS.has(candidate.toLowerCase())) {
      orderId = candidate;
    }
  } else if (genericOrderMatch) {
    const candidate = genericOrderMatch[1].replace(/^#/, '').trim();
    if (!INVALID_ORDER_WORDS.has(candidate.toLowerCase())) {
      orderId = candidate;
    }
  }

  // AliExpress-specific numeric order ID fallback
  if (!orderId && (senderLower.includes('aliexpress') || textLower.includes('aliexpress'))) {
    const aliOrderMatch = fullText.match(/(?:order\s*|objedn[aá]vk[ay]\s*)([0-9]{15,20})\b/i);
    if (aliOrderMatch) {
      orderId = aliOrderMatch[1];
    }
  }

  // Fallback to order ID extracted from URL link data
  if (!orderId) {
    const linkOrderMatch = fullText.match(/(?:\[Extracted Link Data\].*?Order ID:\s*|Order ID:\s*)([a-zA-Z0-9_-]{5,35})/i);
    if (linkOrderMatch) {
      const candidate = linkOrderMatch[1].trim();
      if (!INVALID_ORDER_WORDS.has(candidate.toLowerCase())) {
        orderId = candidate;
      }
    }
  }

  // Fallback to tracking number extracted from URL link data
  if (!trackingNumber) {
    const linkTrackMatch = fullText.match(/(?:\[Extracted Link Data\].*?Tracking:\s*|Tracking:\s*)([a-zA-Z0-9]{6,35})/i);
    if (linkTrackMatch) {
      trackingNumber = linkTrackMatch[1];
    }
  }

  // 3. Merchant detection
  let merchant: string | null = null;

  if (senderLower.includes('amazon') || subjectLower.includes('amazon')) {
    merchant = 'Amazon';
  } else if (
    senderLower.includes('uniqlo') ||
    subjectLower.includes('uniqlo') ||
    textLower.includes('uniqlo') ||
    textLower.includes('arvato')
  ) {
    merchant = 'UNIQLO';
  } else if (senderLower.includes('mchose') || subjectLower.includes('mchose')) {
    merchant = 'MCHOSE';
  } else if (senderLower.includes('apple') || subjectLower.includes('apple')) {
    merchant = 'Apple';
  } else if (senderLower.includes('aliexpress') || subjectLower.includes('aliexpress')) {
    merchant = 'AliExpress';
  } else if (
    senderLower.includes('alza') ||
    subjectLower.includes('alza') ||
    textLower.replace(/alzabox/gi, '').includes('alza')
  ) {
    merchant = 'Alza';
  } else if (senderLower.includes('czc') || subjectLower.includes('czc') || textLower.includes('czc')) {
    merchant = 'CZC';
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

  // Extract true retailer if courier email mentions "balík od [Odesílatel]" or "balík [kód] od [Odesílatel]"
  const courierOdMatch = fullText.match(
    /(?:balík|zásilka|balicek|zasilka)\s+(?:[0-9A-Za-z_-]+\s+)?od\s+([A-Za-z0-9\.\s&-]{2,35}?)(?:\s+(?:je připraven|byl|byla|bude|vám)|\n|$)/i
  );
  if (courierOdMatch && (!merchant || carrier === merchant)) {
    merchant = courierOdMatch[1].trim();
  }

  // 4. Status detection (with multilingual Czech support)
  let status: PackageStatus = 'ordered';

  if (
    textLower.includes('delivered') ||
    textLower.includes('has arrived') ||
    textLower.includes('package was delivered') ||
    textLower.includes('doručeno') ||
    textLower.includes('doručena') ||
    textLower.includes('vyzvednuto') ||
    textLower.includes('byl vyzvednut') ||
    textLower.includes('byla vyzvednuta')
  ) {
    status = 'delivered';
  } else if (
    textLower.includes('out for delivery') ||
    textLower.includes('on its way to your door') ||
    textLower.includes('doručujeme') ||
    textLower.includes('k vyzvednutí') ||
    textLower.includes('na cestě k vám')
  ) {
    status = 'out_for_delivery';
  } else if (
    textLower.includes('shipped') ||
    textLower.includes('dispatched') ||
    textLower.includes('in transit') ||
    textLower.includes('odesláno') ||
    textLower.includes('převzato do přepravy') ||
    textLower.includes('v přepravě') ||
    trackingNumber
  ) {
    status = 'shipped';
  } else {
    status = 'ordered';
  }

  // 5. Item summary heuristic (prioritize explicit body item details over generic subjects)
  let itemSummary: string | null = null;
  const aliItemMatch = fullText.match(/Package details(?:\s*[\.\n\r]+)+([^\n\r]{4,100})/i);
  if (aliItemMatch) {
    const rawItem = aliItemMatch[1].trim().replace(/\.{2,}$/, '').replace(/^【[^】]+】/, '').trim();
    if (rawItem.length > 2) {
      itemSummary = rawItem;
    }
  }

  if (!itemSummary) {
    const subjectClean = email.subject
      .replace(/^(fwd|re|your order of|your amazon\.com order of|order confirmation for|shipment update:?|objednávka:?|potvrzení:?)\s*/i, '')
      .replace(/^(package\s+[a-z0-9]+\s+(?:has an update|has cleared customs|is in your country|is ready to ship|left the departure region):?)\s*/i, '')
      .trim();
    if (subjectClean.length > 3 && !/^\d+\s*packages/i.test(subjectClean)) {
      itemSummary = subjectClean.slice(0, 100);
    }
  }

  // Exclude non-shipping invoices, receipts, and billing notifications
  const isInvoiceOrReceipt =
    !trackingNumber &&
    /\b(invoice|faktura|daňový doklad|danovy doklad|payment receipt|potvrzení platby|potvrzeni platby|platba kartou)\b/i.test(
      email.subject
    );

  if (isInvoiceOrReceipt) {
    return {
      isShipping: false,
      orderId: null,
      trackingNumber: null,
      carrier: null,
      merchant: null,
      itemSummary: null,
      status: 'ordered',
      latestLocation: null,
      lastEventText: null,
    };
  }

  // Exclude account verification, welcome messages, OTPs, and password resets
  const isAccountNotice =
    !trackingNumber &&
    /\b(verification code|verify your email|confirm your email|welcome to|account is ready|activate your account|password reset|security code|two-factor|authenticator|přístupový kód|ověřovací kód)\b/i.test(
      fullText
    );

  // Exclude food delivery and digital invoices unless an explicit parcel tracking number is found
  const isExcludedService =
    !trackingNumber &&
    /\b(uber eats|wolt|bolt food|doordash|grubhub|rohlik|košík|kosik|steam store|playstation store|nintendo eshop|apple services|spotify|netflix)\b/i.test(
      fullText
    );

  const hasShippingContext = /ship|delivery|package|balík|balicek|zasilka|zásilka|doručení|doprava/i.test(fullText);
  const isShipping = Boolean(
    !isExcludedService &&
    !isAccountNotice &&
    (trackingNumber || (orderId && merchant) || (hasShippingContext && (trackingNumber || orderId || merchant)))
  );

  let cleanTracking = isValidTrackingNumber(trackingNumber) ? trackingNumber : null;
  let cleanOrder = isValidOrderId(orderId) ? orderId : null;
  if (cleanTracking && cleanOrder && cleanTracking === cleanOrder) {
    cleanTracking = null;
  }

  let lastEventText: string | null = null;
  if (textLower.includes('alzabox')) {
    if (status === 'delivered') lastEventText = 'Doručeno do AlzaBoxu';
    else if (status === 'out_for_delivery') lastEventText = 'Připraveno k vyzvednutí v AlzaBoxu';
    else lastEventText = 'Odesláno do AlzaBoxu';
  } else if (textLower.includes('vyzvednuto') || textLower.includes('byl vyzvednut')) {
    lastEventText = 'Zásilka vyzvednuta';
  } else if (textLower.includes('delivered') || textLower.includes('doručeno')) {
    lastEventText = 'Delivered';
  } else if (textLower.includes('out for delivery') || textLower.includes('doručujeme')) {
    lastEventText = 'Out for delivery';
  } else if (textLower.includes('k vyzvednutí') || textLower.includes('ready for pickup')) {
    lastEventText = 'Ready for pickup';
  } else if (textLower.includes('shipped') || textLower.includes('odesláno') || textLower.includes('dispatched')) {
    lastEventText = 'Shipped / Dispatched';
  }

  return {
    isShipping,
    orderId: cleanOrder,
    trackingNumber: cleanTracking,
    carrier,
    merchant,
    itemSummary,
    status,
    latestLocation: null,
    lastEventText,
  };
}

/**
 * Routes tracking numbers to 17TRACK universal tracker.
 */
export function getCarrierTrackingUrl(
  _carrier?: string | null,
  trackingNumber?: string | null,
  _orderId?: string | null
): string | null {
  const code = (trackingNumber ?? '').trim();
  if (!code) return null;
  return `https://t.17track.net/en#nums=${encodeURIComponent(code)}`;
}

/**
 * Extracts multiple shipments from an email if it contains distinct packages
 * (e.g. multi-package digest emails with multiple tracking numbers or order IDs).
 */
export function extractShipmentsWithRegex(email: ParsedEmail): ExtractedShipment[] {
  // Check if email has multiple [Package #N] markers in [Extracted Link Data]
  const packageLinkMatches = Array.from(
    email.cleanBody.matchAll(/\[Package #(\d+)\]\s*(?:Order ID:\s*([a-zA-Z0-9_-]+))?\s*(?:Tracking:\s*([a-zA-Z0-9_-]+))?/gi)
  );

  if (packageLinkMatches.length > 1) {
    const results: ExtractedShipment[] = [];

    // Check for AliExpress multi-item section
    // e.g. "Package details\n<status_1>\n<item_1>\n...\n<status_2>\n<item_2>"
    const aliDetailsMatch = email.cleanBody.match(/Package details([\s\S]+?)(?:Prices, deals|Download to get|$)/i);
    const itemSnippets: string[] = [];
    if (aliDetailsMatch) {
      const lines = aliDetailsMatch[1]
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l !== '.');
      const statusPhrases = [
        'at delivery center',
        'in global transit',
        'collected by carrier',
        'collected by the carrier',
        'leaving departure country/region',
        'arrived at departure facility',
        'in your country/region',
        'customs clearance complete',
      ];
      for (const line of lines) {
        const lower = line.toLowerCase();
        if (
          !statusPhrases.some((sp) => lower.includes(sp)) &&
          !/^\d+[\s,]+[A-Za-z0-9]/.test(line) &&
          line.length >= 4
        ) {
          itemSnippets.push(line.replace(/\.{2,}$/, '').replace(/^【[^】]+】/, '').trim());
        }
      }
    }

    for (let i = 0; i < packageLinkMatches.length; i++) {
      const match = packageLinkMatches[i];
      const orderId = match[2] || null;
      const tracking = match[3] || null;
      const itemTitle = itemSnippets[i] || null;

      const base = extractWithRegex(email);

      let carrier = base.carrier;
      if (tracking) {
        if (/^[A-Z]{2}[0-9]{9}NL$/i.test(tracking)) {
          carrier = 'PostNL';
        } else if (/^AP[0-9]{12,16}$/i.test(tracking) || /^LP[0-9]{12,16}$/i.test(tracking)) {
          carrier = 'Cainiao';
        } else if (/^DR[0-9]{9,10}[A-Z]{1,2}$/i.test(tracking)) {
          carrier = 'Česká pošta';
        }
      }

      let cleanTrack = isValidTrackingNumber(tracking) ? tracking : null;
      let cleanOrder = isValidOrderId(orderId) ? orderId : null;
      if (cleanTrack && cleanOrder && cleanTrack === cleanOrder) {
        cleanTrack = null;
      }

      results.push({
        isShipping: true,
        orderId: cleanOrder,
        trackingNumber: cleanTrack,
        carrier,
        merchant: base.merchant || (/aliexpress/i.test(email.sender + email.cleanBody) ? 'AliExpress' : null),
        itemSummary: itemTitle || base.itemSummary,
        status: base.status,
        latestLocation: base.latestLocation,
        lastEventText: base.lastEventText,
      });
    }

    return results;
  }

  // Single shipment fallback
  return [extractWithRegex(email)];
}

/**
 * Extracts all shipments from an email (handles both single-package and multi-package digest emails).
 */
export async function extractShipments(email: ParsedEmail): Promise<ExtractedShipment[]> {
  const apiKey = process.env.GEMINI_API_KEY;

  if (apiKey && apiKey.trim().length > 0) {
    try {
      const batchRes = await extractBatchWithGemini([email], apiKey.trim());
      const res = batchRes.get(email.gmailMessageId);
      if (res) {
        if (!res.isShipping || res.shipments.length === 0) {
          return [];
        }
        return res.shipments;
      }
    } catch (err) {
      console.warn(
        `\x1b[33m[WARN] Gemini extraction failed for ${email.gmailMessageId}, falling back to Regex: ${err instanceof Error ? err.message : String(err)}\x1b[0m`
      );
    }
  }

  return extractShipmentsWithRegex(email);
}

/**
 * Unified single-shipment extractor (preserves backwards compatibility).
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
