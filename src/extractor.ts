import { setTimeout as sleep } from 'node:timers/promises';
import type { BatchExtractionResult, ExtractedShipment, PackageStatus, ParsedEmail } from './types.ts';
import { isValidTrackingNumber, isValidOrderId } from './rules.ts';

const GEMINI_BATCH_SIZE = 5;
const GEMINI_MAX_RETRIES = 3;
const GEMINI_TIMEOUT_MS = 60_000;
const MIN_GEMINI_INTERVAL_MS = 4_200;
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

/**
 * Batched Gemini extraction: sends GEMINI_BATCH_SIZE emails per request, with pacing and 429/5xx backoff.
 * Returns one result per email that Gemini answered for, keyed by Gmail message ID.
 */
export async function extractBatchWithGemini(
  emails: ParsedEmail[],
  apiKey = process.env.GEMINI_API_KEY
): Promise<Map<string, BatchExtractionResult>> {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required for batch Gemini extraction');
  }

  const results = new Map<string, BatchExtractionResult>();
  const model = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash';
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
      // Only this chunk falls back to regex (no result → selectShipments uses regex)
      console.warn(`[GEMINI] Batch of ${chunk.length} emails failed, using regex for them:`, err instanceof Error ? err.message : String(err));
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
          altTrackingNumbers: (s.altTrackingNumbers ?? []).map((t) => t.trim()).filter((t) => isValidTrackingNumber(t)),
        })),
      });
    }
  }

  return results;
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
    if (isValidOrderId(candidate)) {
      orderId = candidate;
    }
  } else if (genericOrderMatch) {
    const candidate = genericOrderMatch[1].replace(/^#/, '').trim();
    if (isValidOrderId(candidate)) {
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
      if (isValidOrderId(candidate)) {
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

  const ids = cleanIdentifiers(trackingNumber, orderId);

  let lastEventText: string | null = null;
  const pinMatch = fullText.match(/(?:PIN|kód(?: pro)? vyzvednutí|heslo pro výdej)[:\s]+([0-9]{4,8})/i);
  const pinSnippet = pinMatch ? ` (PIN: ${pinMatch[1]})` : '';

  if (textLower.includes('alzabox')) {
    if (textLower.includes('k vyzvednutí') || textLower.includes('připraven')) {
      lastEventText = `Připraveno k vyzvednutí v AlzaBoxu${pinSnippet}`;
    } else if (textLower.includes('doručeno')) {
      lastEventText = `Doručeno do AlzaBoxu${pinSnippet}`;
    } else {
      lastEventText = `Odesláno do AlzaBoxu${pinSnippet}`;
    }
  } else if (textLower.includes('k vyzvednutí') || textLower.includes('ready for pickup') || textLower.includes('připraven')) {
    lastEventText = `Připraveno k vyzvednutí${pinSnippet}`;
  } else if (textLower.includes('vyzvednuto') || textLower.includes('byl vyzvednut') || textLower.includes('byla vyzvednuta')) {
    lastEventText = 'Zásilka vyzvednuta z výdejního místa';
  } else if (/doručen|delivered/i.test(textLower)) {
    lastEventText = 'Oznámení: doručeno';
  } else if (textLower.includes('out for delivery') || textLower.includes('doručujeme') || textLower.includes('na cestě k vám')) {
    lastEventText = 'Doručuje se';
  } else if (textLower.includes('shipped') || textLower.includes('odesláno') || textLower.includes('dispatched') || textLower.includes('v přepravě')) {
    lastEventText = 'Odesláno / V přepravě';
  }

  return {
    isShipping,
    ...ids,
    carrier,
    merchant,
    itemSummary,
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

      const ids = cleanIdentifiers(tracking, orderId);
      results.push({
        isShipping: true,
        orderId: ids.orderId,
        trackingNumber: ids.trackingNumber,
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
